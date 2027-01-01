package com.orbising.orbis

import android.annotation.SuppressLint
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaCodecList
import android.media.MediaFormat
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.view.Surface
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.floatOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.SocketAddress
import java.net.StandardProtocolFamily
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.channels.DatagramChannel
import java.nio.channels.SelectionKey
import java.nio.channels.Selector
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

/** ADR-0120 runtime identifier embedded in ArtifactChunkFrame envelopes carrying desktop video frames. */
internal const val REMOTE_DESKTOP_BINARY_RUNTIME_ID = "host:desktop"

/** ADR-0120 prefix for transferId / sessionId values identifying active remote desktop stream sessions. */
internal const val REMOTE_DESKTOP_TRANSFER_PREFIX = "orbis-desktop:"

internal const val REMOTE_DESKTOP_MEDIA_HEADER_BYTES = 20
internal const val REMOTE_DESKTOP_AUDIO_HEADER_BYTES = 16
internal const val REMOTE_DESKTOP_MAX_FRAME_BYTES = 960 * 1024
internal const val REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES = 16 * 1024
internal const val REMOTE_DESKTOP_MOVE_INTERVAL_MS = 16L
internal const val REMOTE_DESKTOP_UDP_DIRECT_MOVE_INTERVAL_MS = 8L
internal const val REMOTE_DESKTOP_CURSOR_ECHO_SUPPRESS_MS = 1_500L
internal const val HELD_MOUSE_LEASE_RENEW_INTERVAL_MS = 5_000L

internal const val ORBU_KIND_PROBE = 0x01
internal const val ORBU_PROBE_FLAG_NOMINATE = 0x01
internal const val ORBU_KIND_PONG = 0x02
internal const val ORBU_KIND_MEDIA = 0x03
internal const val ORBU_KIND_AUDIO = 0x04
internal const val ORBU_KIND_NACK = 0x05
internal const val ORBU_KIND_CONTROL = 0x06
internal const val ORBU_KIND_CONTROL_ACK = 0x07
internal const val ORBU_KIND_KCP = 0x08
internal const val ORBU_KIND_MIC_AUDIO = 0x09
internal const val ORBU_KIND_CAMERA_VIDEO = 0x0A
internal const val ORBU_CAMERA_MAX_SLICE_BYTES = 1150
internal const val ORBU_CONTROL_FLAG_REQUIRES_ACK = 0x01
internal const val ORBU_MAX_NACK_ENTRIES = 16
internal const val ORBU_MAX_CHUNK_RETRANSMITS = 4
internal const val REMOTE_DESKTOP_UDP_CLIENT_STALL_MS = 1_800L
internal const val REMOTE_DESKTOP_UDP_MEDIA_BLACKHOLE_MS = 2_200L
internal const val REMOTE_DESKTOP_UDP_NACK_HOLD_MS = 35L
internal const val REMOTE_DESKTOP_UDP_MAX_HELD_FRAMES = 12
internal const val REMOTE_DESKTOP_UDP_TAIL_NACK_WAIT_MS = 35L
internal const val REMOTE_DESKTOP_UDP_PARTIAL_TTL_MS = 350L
private const val ORBU_CONTROL_HEADER_BYTES = 8
private const val ORBU_MEDIA_HEADER_BYTES = 12
private const val ORBU_NONCE_BYTES = 12
private const val ORBU_TAG_BYTES = 16
private const val ORBU_MAX_DATAGRAM_BYTES = 1200
internal const val ORBU_MAX_ACTIVE_FRAMES = 16
internal const val REMOTE_DESKTOP_DECODER_MAX_PENDING_FRAMES = 32
internal const val REMOTE_DESKTOP_ACK_COALESCE_FRAMES = 4
internal const val REMOTE_DESKTOP_ACK_COALESCE_MAX_MS = 50L
internal const val REMOTE_DESKTOP_PLI_MIN_INTERVAL_MS = 180L

internal fun isRemoteDesktopTransferId(transferId: String): Boolean =
    transferId.startsWith(REMOTE_DESKTOP_TRANSFER_PREFIX)

internal fun newRemoteDesktopSessionId(): String =
    "$REMOTE_DESKTOP_TRANSFER_PREFIX${UUID.randomUUID()}"

private val cachedHardwareHevcDecoderSupport: Boolean by lazy(LazyThreadSafetyMode.PUBLICATION) {
    runCatching {
        val infos = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
        infos.any { info ->
            if (info.isEncoder) return@any false
            val supportsHevc = info.supportedTypes.any { it.equals(MediaFormat.MIMETYPE_VIDEO_HEVC, ignoreCase = true) }
            if (!supportsHevc) return@any false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                info.isHardwareAccelerated
            } else {
                val lower = info.name.lowercase(java.util.Locale.ROOT)
                !lower.startsWith("omx.google.") &&
                    !lower.startsWith("c2.android.") &&
                    !lower.contains(".sw.")
            }
        }
    }.getOrDefault(false)
}

internal fun detectHardwareHevcDecoderSupported(): Boolean = cachedHardwareHevcDecoderSupport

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
    val refreshHz: Int? = null,
)

internal data class RemoteDesktopPermissionsUi(
    val screenRecording: String = "unknown",
    val accessibility: String = "unknown",
)

internal data class RemoteDesktopPolicyUi(
    val enabled: Boolean = true,
    val allowInput: Boolean = true,
    val mcpMode: String? = null,
    val forwardNotifications: Boolean = true,
)

internal data class HostDesktopNotificationEvent(
    val notificationId: String,
    val appName: String? = null,
    val bundleId: String? = null,
    val appId: String? = null,
    val title: String,
    val subtitle: String? = null,
    val body: String? = null,
    val createdAt: Long,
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
    val natKind: String? = null,
    val portDelta: Int? = null,
    val supportsDirectControl: Boolean = false,
    val candidateGeneration: Int? = null,
    val supportsExplicitNomination: Boolean = false,
)

internal fun reconcileUdpOffer(current: RemoteDesktopUdpOffer?, incoming: RemoteDesktopUdpOffer): RemoteDesktopUdpOffer? {
    val previous = current?.takeIf { it.sessionKey == incoming.sessionKey && it.token == incoming.token }
    val generation = incoming.candidateGeneration ?: 0
    if (generation < (previous?.candidateGeneration ?: 0)) return null
    val same = previous?.takeIf { it.candidateGeneration == incoming.candidateGeneration }
    val kind = incoming.natKind?.takeUnless { it == "unknown" } ?: same?.natKind
    val retained = same?.candidates.orEmpty().filterNot { old ->
        generation == 0 && kind == "cone" && old.family == "ipv4" && classifyRemoteDesktopUdpIpv4(old.address) == 5 &&
            incoming.candidates.any { it.family == "ipv4" && it.address == old.address }
    }
    return incoming.copy(
        candidates = (retained + incoming.candidates).distinct(), natKind = kind,
        portDelta = incoming.portDelta ?: same?.portDelta,
        supportsExplicitNomination = incoming.supportsExplicitNomination || previous?.supportsExplicitNomination == true,
    )
}

internal fun birthdayOpenerSignature(ip: String, candidates: List<RemoteDesktopUdpCandidate>): String {
    val ports = candidates.filter { it.family == "ipv4" && it.address == ip }.map { it.port }.distinct().sorted()
    return "opener|$ip|${ports.joinToString(",")}"
}

internal enum class PathEvent { PROBE, CHECK, NOMINATE, STREAM }

internal fun decidePathNomination(
    event: PathEvent, ageMs: Long?, remoteRank: Int, localRank: Int, currentRemoteRank: Int, currentLocalRank: Int,
    seq: Long = 0, highest: Long = 0, sameTuple: Boolean = false,
): Pair<Boolean, Long> {
    val fresh = ageMs != null && ageMs < 1_200
    return when (event) {
        PathEvent.CHECK -> false to highest
        PathEvent.NOMINATE -> {
            val distance = (seq - highest) and 0xffff_ffffL
            val newer = seq != 0L && (highest == 0L || distance in 1L..0x7fff_ffffL)
            if (newer) true to seq else (seq != 0L && seq == highest && sameTuple) to highest
        }
        PathEvent.STREAM -> (sameTuple || (highest == 0L && ageMs == null)) to highest
        PathEvent.PROBE -> (!fresh || remoteRank < currentRemoteRank ||
            (remoteRank == currentRemoteRank && localRank < currentLocalRank)) to highest
    }
}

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
        val scrollPhase: String? = null,
        val velocityX: Double? = null,
        val velocityY: Double? = null,
        val modifiers: List<String>? = null,
        val includeEmptyModifiers: Boolean = false,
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
            scrollPhase?.takeIf { it in ALLOWED_SCROLL_PHASES }?.let { put("scrollPhase", it) }
            velocityX?.takeIf { it.isFinite() }?.let { put("velocityX", it.coerceIn(-131_072.0, 131_072.0)) }
            velocityY?.takeIf { it.isFinite() }?.let { put("velocityY", it.coerceIn(-131_072.0, 131_072.0)) }
            val cleanMods = sanitizeModifiers(modifiers)
            if (cleanMods.isNotEmpty() || includeEmptyModifiers) {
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

    data class Touch(
        val action: String,
        val displayId: String? = null,
        val pointerType: String? = null,
        val touches: List<RemoteDesktopTouchPoint>,
    ) : RemoteDesktopInputEvent {
        override fun toJsonObject(): JsonObject = buildJsonObject {
            val capped = touches.take(10)
            put("kind", "touch")
            put("action", action)
            val resolvedPointerType = pointerType?.takeIf { it == "touch" || it == "pen" }
                ?: capped.firstOrNull { it.pointerType == "pen" }?.pointerType
                ?: capped.firstOrNull { it.pointerType == "touch" }?.pointerType
            resolvedPointerType?.let { put("pointerType", it) }
            displayId?.takeIf { it.isNotBlank() }?.let { put("displayId", it) }
            put("points", buildJsonArray {
                capped.forEach { add(it.toJsonObject(includePointerType = false)) }
            })
        }
    }
}

private val ALLOWED_WIRE_MODIFIERS = setOf("shift", "ctrl", "alt", "meta")
private val ALLOWED_SCROLL_PHASES = setOf("began", "changed", "ended", "momentum", "cancelled")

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
    val controlEnabled: Boolean? = null,
    val audioEnabled: Boolean? = null,
    val micSupported: Boolean? = null,
    val micDeviceName: String? = null,
    val micEnabled: Boolean? = null,
    val cameraSupported: Boolean? = null,
    val cameraDeviceName: String? = null,
    val cameraEnabled: Boolean? = null,
    val cameraFacing: String? = null,
    val clipboardSyncEnabled: Boolean? = null,
    val transportMode: String? = null,
    val targetBitrateKbps: Int? = null,
    val targetFps: Int? = null,
    val udpOffer: RemoteDesktopUdpOffer? = null,
    val uploadDirectory: String? = null,
    val stage: RemoteDesktopStageStateUi? = null,
    val error: String? = null,
)

internal data class RemoteDesktopStagedInputFile(
    val file: File,
    val displayName: String,
    val mimeType: String? = null,
    val deleteAfterUpload: Boolean = true,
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
    val paths: List<String> = emptyList(),
    val pasted: Boolean? = null,
    val autoSync: Boolean = false,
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

internal fun buildHostDesktopNotificationsSetPayload(
    enabled: Boolean,
    requestId: String = connectionRequestId(),
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.notifications.set")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("enabled", enabled)
}

internal fun buildHostDesktopStartPayload(
    sessionId: String,
    requestId: String = connectionRequestId(),
    protocolVersion: Int = PROTOCOL_VERSION,
    displayId: String? = null,
    quality: RemoteDesktopQualityPreset = RemoteDesktopQualityPreset.Auto,
    maxDimension: Int? = null,
    maxFps: Int? = null,
    clientMaxFps: Int? = null,
    preferredCodecs: List<String>? = listOf("h264", "jpeg"),
    controlEnabled: Boolean = true,
    audioEnabled: Boolean? = null,
    micEnabled: Boolean? = null,
    cameraEnabled: Boolean? = null,
    cameraFacing: String? = null,
    clipboardSyncEnabled: Boolean? = null,
    udpCandidates: List<RemoteDesktopUdpCandidate>? = null,
    udpCandidateGeneration: Int? = null,
    udpNatKind: String? = null,
    udpPortDelta: Int? = null,
    stageMode: RemoteDesktopStageMode? = null,
    viewportPoints: RemoteDesktopStageViewport? = null,
    targetWindowId: String? = null,
    clearTargetWindowId: Boolean = false,
    privacyCover: Boolean? = null,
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
        maxDimension?.let { put("maxDimension", it.coerceIn(320, 4096)) }
        maxFps?.let { put("maxFps", it.coerceIn(1, 120)) }
        clientMaxFps?.let { put("clientMaxFps", it.coerceIn(30, 120)) }
        preferredCodecs?.filter { it == "hevc" || it == "h264" || it == "jpeg" }?.distinct()?.take(3)
            ?.takeIf { it.isNotEmpty() }
            ?.let { codecs -> put("preferredCodecs", JsonArray(codecs.map(::JsonPrimitive))) }
        put("controlEnabled", controlEnabled)
        audioEnabled?.let { put("audioEnabled", it) }
        micEnabled?.let { put("micEnabled", it) }
        cameraEnabled?.let { put("cameraEnabled", it) }
        cameraFacing?.takeIf { it == "front" || it == "back" }?.let { put("cameraFacing", it) }
        clipboardSyncEnabled?.let { put("clipboardSyncEnabled", it) }
        udpCandidateGeneration?.let {
            put("udpCandidateGeneration", it)
            put("udpSupportsExplicitNomination", true)
        }
        udpCandidates?.take(16)?.takeIf { it.isNotEmpty() }?.let { candidates ->
            put("udpCandidates", encodeUdpCandidatesJson(candidates))
        }
        udpNatKind?.takeIf { it in ALLOWED_NAT_KINDS }?.let { put("udpNatKind", it) }
        udpPortDelta?.let { put("udpPortDelta", it.coerceIn(-64, 64)) }
        stageMode?.let { put("stageMode", it.wireValue) }
        viewportPoints?.let { put("viewportPoints", it.toJsonObject()) }
        if (clearTargetWindowId) {
            put("targetWindowId", JsonNull)
        } else {
            targetWindowId?.takeIf { it.isNotBlank() }?.let { put("targetWindowId", it.take(128)) }
        }
        privacyCover?.let { put("privacyCover", it) }
    }
}

private val ALLOWED_NAT_KINDS = setOf("cone", "easy_sym", "hard_sym", "unknown")

internal fun buildHostDesktopConfigurePayload(
    sessionId: String,
    requestId: String = connectionRequestId(),
    protocolVersion: Int = PROTOCOL_VERSION,
    displayId: String? = null,
    quality: RemoteDesktopQualityPreset? = null,
    maxDimension: Int? = null,
    maxFps: Int? = null,
    clientMaxFps: Int? = null,
    controlEnabled: Boolean? = null,
    audioEnabled: Boolean? = null,
    micEnabled: Boolean? = null,
    cameraEnabled: Boolean? = null,
    cameraFacing: String? = null,
    clipboardSyncEnabled: Boolean? = null,
    requestKeyframe: Boolean? = null,
    udpCandidates: List<RemoteDesktopUdpCandidate>? = null,
    udpCandidateGeneration: Int? = null,
    udpNatKind: String? = null,
    udpPortDelta: Int? = null,
    stageMode: RemoteDesktopStageMode? = null,
    viewportPoints: RemoteDesktopStageViewport? = null,
    targetWindowId: String? = null,
    clearTargetWindowId: Boolean = false,
    privacyCover: Boolean? = null,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.configure")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("sessionId", sessionId)
    displayId?.takeIf { it.isNotBlank() }?.let { put("displayId", it) }
    quality?.let { put("quality", it.wireValue) }
    maxDimension?.let { put("maxDimension", it.coerceIn(320, 4096)) }
    maxFps?.let { put("maxFps", it.coerceIn(1, 120)) }
    clientMaxFps?.let { put("clientMaxFps", it.coerceIn(30, 120)) }
    controlEnabled?.let { put("controlEnabled", it) }
    audioEnabled?.let { put("audioEnabled", it) }
    micEnabled?.let { put("micEnabled", it) }
    cameraEnabled?.let { put("cameraEnabled", it) }
    cameraFacing?.takeIf { it == "front" || it == "back" }?.let { put("cameraFacing", it) }
    clipboardSyncEnabled?.let { put("clipboardSyncEnabled", it) }
    requestKeyframe?.let { put("requestKeyframe", it) }
    udpCandidateGeneration?.let {
        put("udpCandidateGeneration", it)
        put("udpSupportsExplicitNomination", true)
    }
    udpCandidates?.take(16)?.takeIf { it.isNotEmpty() }?.let { candidates ->
        put("udpCandidates", encodeUdpCandidatesJson(candidates))
    }
    udpNatKind?.takeIf { it in ALLOWED_NAT_KINDS }?.let { put("udpNatKind", it) }
    udpPortDelta?.let { put("udpPortDelta", it.coerceIn(-64, 64)) }
    stageMode?.let { put("stageMode", it.wireValue) }
    viewportPoints?.let { put("viewportPoints", it.toJsonObject()) }
    if (clearTargetWindowId) {
        put("targetWindowId", JsonNull)
    } else {
        targetWindowId?.takeIf { it.isNotBlank() }?.let { put("targetWindowId", it.take(128)) }
    }
    privacyCover?.let { put("privacyCover", it) }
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

internal fun buildHostDesktopMicFramePayload(
    sessionId: String,
    dataBase64: String,
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.mic.frame")
    put("protocolVersion", protocolVersion)
    put("sessionId", sessionId)
    put("dataBase64", dataBase64)
}

internal fun buildHostDesktopCameraFramePayload(
    sessionId: String,
    dataBase64: String,
    width: Int,
    height: Int,
    rotation: Int,
    facing: String,
    seq: Long,
    codec: String = "jpeg",
    isKeyframe: Boolean? = null,
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.camera.frame")
    put("protocolVersion", protocolVersion)
    put("sessionId", sessionId)
    put("dataBase64", dataBase64)
    put("codec", codec)
    isKeyframe?.let { put("isKeyframe", it) }
    put("width", width)
    put("height", height)
    put("rotation", rotation)
    put("facing", facing)
    put("seq", seq)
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
    paths: List<String>? = null,
    paste: Boolean? = null,
    pasteMode: String? = null,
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
    if (action == "write_files" && !paths.isNullOrEmpty()) {
        put("paths", buildJsonArray {
            paths.take(16).forEach { add(JsonPrimitive(it.take(4096))) }
        })
        paste?.let { put("paste", it) }
        pasteMode?.let { put("pasteMode", it) }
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
        allowInput = policyObj?.bool("allowInput", true) ?: true,
        mcpMode = policyObj?.str("mcpMode"),
        forwardNotifications = policyObj?.bool("forwardNotifications", true) ?: true,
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
            refreshHz = (d["refreshHz"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 1..500 },
        )
    }

    val supportedCodecs = (obj["supportedCodecs"] as? JsonArray).orEmpty()
        .mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        .filter { it == "hevc" || it == "h264" || it == "jpeg" }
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
            val natKind = offerObj.str("natKind")?.takeIf { it in ALLOWED_NAT_KINDS }
            val portDelta = (offerObj["portDelta"] as? JsonPrimitive)?.intOrNull
            val supportsDirectControl = offerObj.bool("supportsDirectControl", false)
            RemoteDesktopUdpOffer(
                sessionKey = sessionKey,
                token = token,
                candidates = candidates,
                natKind = natKind,
                portDelta = portDelta,
                supportsDirectControl = supportsDirectControl,
                candidateGeneration = (offerObj["candidateGeneration"] as? JsonPrimitive)?.intOrNull,
                supportsExplicitNomination = offerObj.bool("supportsExplicitNomination", false),
            )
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
        controlEnabled = (obj["controlEnabled"] as? JsonPrimitive)?.booleanOrNull,
        audioEnabled = (obj["audioEnabled"] as? JsonPrimitive)?.booleanOrNull,
        micSupported = (obj["micSupported"] as? JsonPrimitive)?.booleanOrNull,
        micDeviceName = obj.str("micDeviceName"),
        micEnabled = (obj["micEnabled"] as? JsonPrimitive)?.booleanOrNull,
        cameraSupported = (obj["cameraSupported"] as? JsonPrimitive)?.booleanOrNull,
        cameraDeviceName = obj.str("cameraDeviceName"),
        cameraEnabled = (obj["cameraEnabled"] as? JsonPrimitive)?.booleanOrNull,
        cameraFacing = obj.str("cameraFacing"),
        clipboardSyncEnabled = (obj["clipboardSyncEnabled"] as? JsonPrimitive)?.booleanOrNull,
        transportMode = obj.str("transportMode"),
        targetBitrateKbps = (obj["targetBitrateKbps"] as? JsonPrimitive)?.intOrNull,
        targetFps = (obj["targetFps"] as? JsonPrimitive)?.intOrNull,
        udpOffer = udpOffer,
        uploadDirectory = obj.str("uploadDirectory"),
        stage = parseRemoteDesktopStageState(obj["stage"] as? JsonObject),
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
    val paths = (obj["paths"] as? JsonArray).orEmpty().mapNotNull { el ->
        (el as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }
    }
    val pasted = (obj["pasted"] as? JsonPrimitive)?.booleanOrNull
    val autoSync = (obj["autoSync"] as? JsonPrimitive)?.booleanOrNull ?: false
    val error = (obj["error"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    return HostDesktopClipboardResultUi(
        requestId = requestId,
        sessionId = sessionId,
        ok = ok,
        text = text,
        paths = paths,
        pasted = pasted,
        autoSync = autoSync,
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
        (frame.codec != "h264" && frame.codec != "jpeg" && frame.codec != "hevc") ||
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
    out[4] = when (frame.codec) {
        "h264" -> 1
        "jpeg" -> 2
        else -> 3
    }.toByte()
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
    if (codecCode != 1 && codecCode != 2 && codecCode != 3) {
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
        codec = when (codecCode) {
            1 -> "h264"
            2 -> "jpeg"
            else -> "hevc"
        },
        keyframe = (flags and 1) == 1,
        width = width,
        height = height,
        scalePercent = scalePercent,
        seq = seq,
        timestampMs = timestampMs,
        data = input.copyOfRange(REMOTE_DESKTOP_MEDIA_HEADER_BYTES, input.size),
    )
}

// ── Binary Audio Packet ("ORBA", 16 bytes + IMA ADPCM / PCM16LE) ──

internal data class RemoteDesktopAudioPacket(
    val codec: String,
    val channels: Int,
    val sampleRate: Int,
    val sampleFrames: Int,
    val seq: Int,
    val timestampMs: Long,
    val data: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is RemoteDesktopAudioPacket) return false
        return codec == other.codec &&
            channels == other.channels &&
            sampleRate == other.sampleRate &&
            sampleFrames == other.sampleFrames &&
            seq == other.seq &&
            timestampMs == other.timestampMs &&
            data.contentEquals(other.data)
    }

    override fun hashCode(): Int {
        var result = codec.hashCode()
        result = 31 * result + channels
        result = 31 * result + sampleRate
        result = 31 * result + sampleFrames
        result = 31 * result + seq
        result = 31 * result + timestampMs.hashCode()
        result = 31 * result + data.contentHashCode()
        return result
    }
}

internal fun isRemoteDesktopAudioPacket(input: ByteArray): Boolean =
    input.size > REMOTE_DESKTOP_AUDIO_HEADER_BYTES &&
        input[0] == 'O'.code.toByte() &&
        input[1] == 'R'.code.toByte() &&
        input[2] == 'B'.code.toByte() &&
        input[3] == 'A'.code.toByte()

internal fun encodeRemoteDesktopAudioPacket(packet: RemoteDesktopAudioPacket): ByteArray {
    val srDiv100 = packet.sampleRate / 100
    if (
        (packet.codec != "adpcm_ima" && packet.codec != "pcm16le") ||
        (packet.channels != 1 && packet.channels != 2) ||
        srDiv100 !in 80..1920 || srDiv100 * 100 != packet.sampleRate ||
        packet.sampleFrames !in 1..8192 ||
        packet.data.isEmpty() ||
        packet.data.size + REMOTE_DESKTOP_AUDIO_HEADER_BYTES > REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES
    ) {
        throw IllegalArgumentException("invalid_remote_desktop_audio_packet")
    }
    val out = ByteArray(REMOTE_DESKTOP_AUDIO_HEADER_BYTES + packet.data.size)
    out[0] = 'O'.code.toByte()
    out[1] = 'R'.code.toByte()
    out[2] = 'B'.code.toByte()
    out[3] = 'A'.code.toByte()
    out[4] = (if (packet.codec == "adpcm_ima") 1 else 2).toByte()
    out[5] = packet.channels.toByte()
    val buf = ByteBuffer.wrap(out).order(ByteOrder.BIG_ENDIAN)
    buf.putShort(6, srDiv100.toShort())
    buf.putShort(8, packet.sampleFrames.toShort())
    buf.putShort(10, (packet.seq and 0xFFFF).toShort())
    buf.putInt(12, (packet.timestampMs and 0xFFFFFFFFL).toInt())
    packet.data.copyInto(out, REMOTE_DESKTOP_AUDIO_HEADER_BYTES)
    return out
}

internal fun decodeRemoteDesktopAudioPacket(input: ByteArray): RemoteDesktopAudioPacket {
    if (!isRemoteDesktopAudioPacket(input) || input.size > REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES) {
        throw IllegalArgumentException("invalid_remote_desktop_audio_packet")
    }
    val codecCode = input[4].toInt() and 0xFF
    if (codecCode != 1 && codecCode != 2) {
        throw IllegalArgumentException("invalid_remote_desktop_audio_packet")
    }
    val channels = input[5].toInt() and 0xFF
    if (channels != 1 && channels != 2) {
        throw IllegalArgumentException("invalid_remote_desktop_audio_packet")
    }
    val buf = ByteBuffer.wrap(input).order(ByteOrder.BIG_ENDIAN)
    val srDiv100 = buf.getShort(6).toInt() and 0xFFFF
    val sampleFrames = buf.getShort(8).toInt() and 0xFFFF
    if (srDiv100 !in 80..1920 || sampleFrames !in 1..8192) {
        throw IllegalArgumentException("invalid_remote_desktop_audio_packet")
    }
    val seq = buf.getShort(10).toInt() and 0xFFFF
    val timestampMs = buf.getInt(12).toLong() and 0xFFFFFFFFL
    val payloadLen = input.size - REMOTE_DESKTOP_AUDIO_HEADER_BYTES
    val expectedBytes = if (codecCode == 1) {
        if (channels == 2) 8 + sampleFrames else 4 + (sampleFrames + 1) / 2
    } else {
        sampleFrames * channels * 2
    }
    if (payloadLen != expectedBytes) {
        throw IllegalArgumentException("invalid_remote_desktop_audio_packet")
    }
    return RemoteDesktopAudioPacket(
        codec = if (codecCode == 1) "adpcm_ima" else "pcm16le",
        channels = channels,
        sampleRate = srDiv100 * 100,
        sampleFrames = sampleFrames,
        seq = seq,
        timestampMs = timestampMs,
        data = input.copyOfRange(REMOTE_DESKTOP_AUDIO_HEADER_BYTES, input.size),
    )
}

private val IMA_ADPCM_INDEX_TABLE = intArrayOf(
    -1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8,
)
private val IMA_ADPCM_STEP_TABLE = intArrayOf(
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
    50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
    253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
    1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
    3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
    11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
    32767,
)

internal fun decodeImaAdpcmPayload(
    payload: ByteArray,
    channels: Int,
    sampleFrames: Int,
): ShortArray {
    fun decodeNibble(code: Int, state: IntArray): Short {
        val step = IMA_ADPCM_STEP_TABLE[state[1]]
        var vpdiff = step shr 3
        if ((code and 4) != 0) vpdiff += step
        if ((code and 2) != 0) vpdiff += step shr 1
        if ((code and 1) != 0) vpdiff += step shr 2
        val pred = (if ((code and 8) != 0) state[0] - vpdiff else state[0] + vpdiff)
            .coerceIn(-32768, 32767)
        state[0] = pred
        state[1] = (state[1] + IMA_ADPCM_INDEX_TABLE[code and 0x0F]).coerceIn(0, 88)
        return pred.toShort()
    }

    val le = ByteBuffer.wrap(payload).order(ByteOrder.LITTLE_ENDIAN)
    if (channels == 2) {
        require(payload.size >= 8 + sampleFrames) { "invalid_adpcm_stereo_payload" }
        val left = intArrayOf(le.getShort(0).toInt(), (payload[2].toInt() and 0xFF).coerceIn(0, 88))
        val right = intArrayOf(le.getShort(4).toInt(), (payload[6].toInt() and 0xFF).coerceIn(0, 88))
        val out = ShortArray(sampleFrames * 2)
        for (i in 0 until sampleFrames) {
            val b = payload[8 + i].toInt() and 0xFF
            out[i * 2] = decodeNibble(b and 0x0F, left)
            out[i * 2 + 1] = decodeNibble((b ushr 4) and 0x0F, right)
        }
        return out
    }
    val needed = 4 + (sampleFrames + 1) / 2
    require(payload.size >= needed) { "invalid_adpcm_mono_payload" }
    val mono = intArrayOf(le.getShort(0).toInt(), (payload[2].toInt() and 0xFF).coerceIn(0, 88))
    val out = ShortArray(sampleFrames)
    for (i in 0 until sampleFrames) {
        val b = payload[4 + (i ushr 1)].toInt() and 0xFF
        val nibble = if ((i and 1) == 0) (b and 0x0F) else ((b ushr 4) and 0x0F)
        out[i] = decodeNibble(nibble, mono)
    }
    return out
}

internal class ImaAdpcmMonoState(
    var predictor: Int = 0,
    var stepIndex: Int = 0,
) {
    fun reset() {
        predictor = 0
        stepIndex = 0
    }
}

internal fun encodeImaAdpcmMonoPayload(
    monoPcm16: ShortArray,
    sampleFrames: Int = monoPcm16.size,
    state: ImaAdpcmMonoState = ImaAdpcmMonoState(),
): ByteArray {
    require(sampleFrames in 1..monoPcm16.size) { "invalid_mono_pcm_samples" }
    fun encodeSample(sample: Int): Int {
        val step = IMA_ADPCM_STEP_TABLE[state.stepIndex]
        var diff = sample - state.predictor
        var sign = 0
        if (diff < 0) {
            sign = 8
            diff = -diff
        }
        var code = 0
        var vpdiff = step shr 3
        if (diff >= step) {
            code = code or 4
            diff -= step
            vpdiff += step
        }
        val halfStep = step shr 1
        if (diff >= halfStep) {
            code = code or 2
            diff -= halfStep
            vpdiff += halfStep
        }
        val quarterStep = step shr 2
        if (diff >= quarterStep) {
            code = code or 1
            vpdiff += quarterStep
        }
        state.predictor = (if (sign != 0) state.predictor - vpdiff else state.predictor + vpdiff)
            .coerceIn(-32768, 32767)
        code = code or sign
        state.stepIndex = (state.stepIndex + IMA_ADPCM_INDEX_TABLE[code]).coerceIn(0, 88)
        return code and 0x0F
    }

    state.predictor = state.predictor.coerceIn(-32768, 32767)
    state.stepIndex = state.stepIndex.coerceIn(0, 88)
    val out = ByteArray(4 + (sampleFrames + 1) / 2)
    ByteBuffer.wrap(out, 0, 2).order(ByteOrder.LITTLE_ENDIAN).putShort(state.predictor.toShort())
    out[2] = state.stepIndex.toByte()
    out[3] = 0
    var i = 0
    while (i < sampleFrames) {
        val low = encodeSample(monoPcm16[i].toInt())
        val high = if (i + 1 < sampleFrames) encodeSample(monoPcm16[i + 1].toInt()) else 0
        out[4 + (i ushr 1)] = ((high shl 4) or low).toByte()
        i += 2
    }
    return out
}

internal fun decodeAudioPacketPcm16(packet: RemoteDesktopAudioPacket): ShortArray =
    if (packet.codec == "adpcm_ima") {
        decodeImaAdpcmPayload(packet.data, packet.channels, packet.sampleFrames)
    } else {
        val count = packet.sampleFrames * packet.channels
        require(packet.data.size >= count * 2) { "invalid_pcm16le_payload" }
        val out = ShortArray(count)
        ByteBuffer.wrap(packet.data).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(out)
        out
    }

// ── Authenticated UDP P2P ("ORBU" AES-256-GCM) ──

internal data class OrbuChunkRef(
    val frameSeq: Long,
    val chunkIdx: Int,
)

internal sealed interface OrbuDecodedPacket {
    data class Control(val kind: Int, val plaintext: ByteArray) : OrbuDecodedPacket
    data class DirectControl(val flags: Int, val plaintext: ByteArray) : OrbuDecodedPacket
    data class MediaChunk(
        val frameSeq: Long,
        val chunkIdx: Int,
        val chunkCount: Int,
        val payload: ByteArray,
    ) : OrbuDecodedPacket
    data class Audio(val orbaPayload: ByteArray) : OrbuDecodedPacket
    data class Kcp(val compoundKcp: ByteArray) : OrbuDecodedPacket
}

/**
 * Builds an `"ORBU"` `kind = 1` (probe), `kind = 2` (pong), or `kind = 7` (control ACK) packet:
 * `header = "ORBU" + kind + 0x00,0x00,0x00 + 12B nonce`, `AAD = header[0..8]`, `plaintext = tokenBytes[+seq]`.
 */
internal fun encodeOrbuControlPacket(
    kind: Int = ORBU_KIND_PROBE,
    sessionKey: ByteArray,
    plaintext: ByteArray,
    nonce: ByteArray = Crypto.randomBytes(ORBU_NONCE_BYTES),
    nominate: Boolean = false,
): ByteArray {
    require(kind == ORBU_KIND_PROBE || kind == ORBU_KIND_PONG || kind == ORBU_KIND_CONTROL_ACK) {
        "invalid ORBU control kind"
    }
    require(nonce.size == ORBU_NONCE_BYTES) { "nonce must be 12 bytes" }
    val aad = byteArrayOf(
        'O'.code.toByte(),
        'R'.code.toByte(),
        'B'.code.toByte(),
        'U'.code.toByte(),
        kind.toByte(),
        (if (kind == ORBU_KIND_PROBE && nominate) ORBU_PROBE_FLAG_NOMINATE else 0).toByte(),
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
 * Encrypts a compound KCP datagram (`24..1164 B`) inside an `"ORBU"` `kind = 8` AES-256-GCM UDP packet (`<= 1200 B`).
 */
internal fun encodeOrbuKcpPacket(
    sessionKey: ByteArray,
    compoundKcp: ByteArray,
    nonce: ByteArray = Crypto.randomBytes(ORBU_NONCE_BYTES),
): ByteArray {
    val maxPlaintext = ORBU_MAX_DATAGRAM_BYTES - ORBU_CONTROL_HEADER_BYTES - ORBU_NONCE_BYTES - ORBU_TAG_BYTES
    require(compoundKcp.size in 24..maxPlaintext) {
        "invalid ORBU KCP payload byte length: ${compoundKcp.size}"
    }
    require(nonce.size == ORBU_NONCE_BYTES) { "nonce must be 12 bytes" }
    val aad = byteArrayOf(
        'O'.code.toByte(),
        'R'.code.toByte(),
        'B'.code.toByte(),
        'U'.code.toByte(),
        ORBU_KIND_KCP.toByte(),
        0,
        0,
        0,
    )
    val sealed = Crypto.sealAead(sessionKey, nonce, aad, compoundKcp)
    val out = ByteArray(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + sealed.size)
    aad.copyInto(out, 0)
    nonce.copyInto(out, ORBU_CONTROL_HEADER_BYTES)
    sealed.copyInto(out, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
    return out
}

/**
 * Builds a client -> Host `"ORBU"` `kind = 6` direct encrypted control packet carrying
 * `host.desktop.input` or `host.desktop.frame.ack` directly over P2P UDP (`<= 1200B` MTU-safe).
 */
internal fun encodeOrbuDirectControlPacket(
    sessionKey: ByteArray,
    tokenBytes: ByteArray,
    controlSeq: Long,
    jsonBytes: ByteArray,
    requiresAck: Boolean,
    nonce: ByteArray = Crypto.randomBytes(ORBU_NONCE_BYTES),
): ByteArray {
    require(nonce.size == ORBU_NONCE_BYTES) { "nonce must be 12 bytes" }
    val totalLen = ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + tokenBytes.size + 4 + jsonBytes.size + ORBU_TAG_BYTES
    require(jsonBytes.size >= 2 && totalLen <= ORBU_MAX_DATAGRAM_BYTES) {
        "ORBU direct control packet exceeds MTU budget"
    }
    val aad = byteArrayOf(
        'O'.code.toByte(),
        'R'.code.toByte(),
        'B'.code.toByte(),
        'U'.code.toByte(),
        ORBU_KIND_CONTROL.toByte(),
        (if (requiresAck) ORBU_CONTROL_FLAG_REQUIRES_ACK else 0).toByte(),
        0,
        0,
    )
    val plaintext = ByteArray(tokenBytes.size + 4 + jsonBytes.size)
    tokenBytes.copyInto(plaintext, 0)
    ByteBuffer.wrap(plaintext, tokenBytes.size, 4)
        .order(ByteOrder.BIG_ENDIAN)
        .putInt((controlSeq and 0xFFFFFFFFL).toInt())
    jsonBytes.copyInto(plaintext, tokenBytes.size + 4)
    val sealed = Crypto.sealAead(sessionKey, nonce, aad, plaintext)
    val out = ByteArray(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + sealed.size)
    aad.copyInto(out, 0)
    nonce.copyInto(out, ORBU_CONTROL_HEADER_BYTES)
    sealed.copyInto(out, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
    return out
}

internal const val ORBU_NACK_FLAG_WIDE_INDEX = 0x01
internal const val ORBU_MAX_CHUNKS = 4095

/**
 * Splits an `"ORBD"` media payload into MTU-safe `"ORBU"` `kind = 3` AES-256-GCM datagrams:
 * `"ORBU" + 0x03 + chunkIdxLo + chunkCountLo + ((chunkIdxHi<<4)|chunkCountHi) + frameSeq(4B BE) + 12B nonce + ciphertext+16B tag`,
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
    require(chunkCount in 1..ORBU_MAX_CHUNKS) { "ORBU chunkCount exceeds 12-bit ceiling" }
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
        aad[5] = (idx and 0xFF).toByte()
        aad[6] = (chunkCount and 0xFF).toByte()
        aad[7] = ((((idx ushr 8) and 0x0F) shl 4) or ((chunkCount ushr 8) and 0x0F)).toByte()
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

/**
 * Builds a client -> Host `"ORBU"` `kind = 9` atomic encrypted microphone audio packet (`<= 1200B`):
 * `header = "ORBU" + 0x09 + 0,0,0` (`AAD = header[0..8]`), `plaintext = tokenUtf8 + rawOrbaBytes`.
 */
internal fun encodeOrbuMicAudioPacket(
    sessionKey: ByteArray,
    tokenBytes: ByteArray,
    orbaPayload: ByteArray,
    nonce: ByteArray = Crypto.randomBytes(ORBU_NONCE_BYTES),
): ByteArray {
    require(nonce.size == ORBU_NONCE_BYTES) { "nonce must be 12 bytes" }
    val totalLen = ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + tokenBytes.size + orbaPayload.size + ORBU_TAG_BYTES
    require(orbaPayload.size > REMOTE_DESKTOP_AUDIO_HEADER_BYTES && totalLen <= ORBU_MAX_DATAGRAM_BYTES) {
        "ORBU mic audio packet exceeds MTU budget ($totalLen)"
    }
    val aad = byteArrayOf(
        'O'.code.toByte(),
        'R'.code.toByte(),
        'B'.code.toByte(),
        'U'.code.toByte(),
        ORBU_KIND_MIC_AUDIO.toByte(),
        0,
        0,
        0,
    )
    val plaintext = ByteArray(tokenBytes.size + orbaPayload.size)
    tokenBytes.copyInto(plaintext, 0)
    orbaPayload.copyInto(plaintext, tokenBytes.size)
    val sealed = Crypto.sealAead(sessionKey, nonce, aad, plaintext)
    val out = ByteArray(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + sealed.size)
    aad.copyInto(out, 0)
    nonce.copyInto(out, ORBU_CONTROL_HEADER_BYTES)
    sealed.copyInto(out, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
    return out
}

internal fun buildOrbcCameraPacket(
    payload: ByteArray,
    width: Int,
    height: Int,
    rotation: Int,
    facing: String,
    seq: Long,
    isKeyframe: Boolean,
    codecCode: Int = 0,
): ByteArray {
    val normRot = ((rotation % 360) + 360) % 360
    val rotIdx = (normRot / 90) and 0x03
    val flags = (if (isKeyframe) 0x01 else 0x00) or
        (if (facing == "front") 0x02 else 0x00) or
        (rotIdx shl 2)
    val out = ByteArray(16 + payload.size)
    out[0] = 'O'.code.toByte()
    out[1] = 'R'.code.toByte()
    out[2] = 'B'.code.toByte()
    out[3] = 'C'.code.toByte()
    out[4] = 1.toByte()
    out[5] = flags.toByte()
    out[6] = ((width shr 8) and 0xFF).toByte()
    out[7] = (width and 0xFF).toByte()
    out[8] = ((height shr 8) and 0xFF).toByte()
    out[9] = (height and 0xFF).toByte()
    val seq32 = (seq and 0xFFFFFFFFL).toInt()
    out[10] = ((seq32 ushr 24) and 0xFF).toByte()
    out[11] = ((seq32 ushr 16) and 0xFF).toByte()
    out[12] = ((seq32 ushr 8) and 0xFF).toByte()
    out[13] = (seq32 and 0xFF).toByte()
    out[14] = ((codecCode shr 8) and 0xFF).toByte()
    out[15] = (codecCode and 0xFF).toByte()
    payload.copyInto(out, 16)
    return out
}

internal fun encodeOrbuCameraChunkPacket(
    sessionKey: ByteArray,
    frameId: Int,
    chunkIndex: Int,
    chunkCount: Int,
    src: ByteArray,
    srcOffset: Int,
    srcLen: Int,
    nonce: ByteArray = Crypto.randomBytes(ORBU_NONCE_BYTES),
): ByteArray {
    val aad = byteArrayOf(
        'O'.code.toByte(),
        'R'.code.toByte(),
        'B'.code.toByte(),
        'U'.code.toByte(),
        ORBU_KIND_CAMERA_VIDEO.toByte(),
        0,
        0,
        0,
    )
    val plaintext = ByteArray(6 + srcLen)
    plaintext[0] = ((frameId shr 8) and 0xFF).toByte()
    plaintext[1] = (frameId and 0xFF).toByte()
    plaintext[2] = ((chunkIndex shr 8) and 0xFF).toByte()
    plaintext[3] = (chunkIndex and 0xFF).toByte()
    plaintext[4] = ((chunkCount shr 8) and 0xFF).toByte()
    plaintext[5] = (chunkCount and 0xFF).toByte()
    src.copyInto(plaintext, 6, srcOffset, srcOffset + srcLen)
    val sealed = Crypto.sealAead(sessionKey, nonce, aad, plaintext)
    val out = ByteArray(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + sealed.size)
    aad.copyInto(out, 0)
    nonce.copyInto(out, ORBU_CONTROL_HEADER_BYTES)
    sealed.copyInto(out, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
    return out
}

internal fun encodeOrbuAudioPacket(
    sessionKey: ByteArray,
    orbaPayload: ByteArray,
    nonce: ByteArray = Crypto.randomBytes(ORBU_NONCE_BYTES),
): ByteArray {
    require(orbaPayload.isNotEmpty() && orbaPayload.size <= REMOTE_DESKTOP_MAX_AUDIO_PACKET_BYTES) {
        "invalid ORBA payload size"
    }
    require(nonce.size == ORBU_NONCE_BYTES) { "nonce must be 12 bytes" }
    val aad = byteArrayOf(
        'O'.code.toByte(),
        'R'.code.toByte(),
        'B'.code.toByte(),
        'U'.code.toByte(),
        ORBU_KIND_AUDIO.toByte(),
        0,
        0,
        0,
    )
    val sealed = Crypto.sealAead(sessionKey, nonce, aad, orbaPayload)
    val out = ByteArray(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + sealed.size)
    aad.copyInto(out, 0)
    nonce.copyInto(out, ORBU_CONTROL_HEADER_BYTES)
    sealed.copyInto(out, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
    return out
}

/**
 * Builds a client -> Host `"ORBU"` `kind = 5` selective chunk NACK packet requesting 1-RTT
 * retransmission of up to 16 missing `(frameSeq, chunkIdx)` slices.
 */
internal fun encodeOrbuNackPacket(
    sessionKey: ByteArray,
    tokenBytes: ByteArray,
    missing: List<OrbuChunkRef>,
    nonce: ByteArray = Crypto.randomBytes(ORBU_NONCE_BYTES),
): ByteArray {
    val entries = missing.take(ORBU_MAX_NACK_ENTRIES)
    require(entries.isNotEmpty()) { "ORBU NACK requires at least 1 missing chunk" }
    require(nonce.size == ORBU_NONCE_BYTES) { "nonce must be 12 bytes" }
    val wideIndex = entries.any { it.chunkIdx > 255 }
    val entryBytes = if (wideIndex) 6 else 5
    val aad = byteArrayOf(
        'O'.code.toByte(),
        'R'.code.toByte(),
        'B'.code.toByte(),
        'U'.code.toByte(),
        ORBU_KIND_NACK.toByte(),
        entries.size.toByte(),
        (if (wideIndex) ORBU_NACK_FLAG_WIDE_INDEX else 0).toByte(),
        0,
    )
    val plaintext = ByteArray(tokenBytes.size + entries.size * entryBytes)
    tokenBytes.copyInto(plaintext, 0)
    val buf = ByteBuffer.wrap(plaintext).order(ByteOrder.BIG_ENDIAN)
    var offset = tokenBytes.size
    for (item in entries) {
        require(item.chunkIdx in 0 until ORBU_MAX_CHUNKS) { "ORBU NACK chunkIdx out of 12-bit bounds" }
        buf.putInt(offset, (item.frameSeq and 0xFFFFFFFFL).toInt())
        if (wideIndex) {
            buf.putShort(offset + 4, (item.chunkIdx and 0xFFFF).toShort())
        } else {
            plaintext[offset + 4] = (item.chunkIdx and 0xFF).toByte()
        }
        offset += entryBytes
    }
    val sealed = Crypto.sealAead(sessionKey, nonce, aad, plaintext)
    val out = ByteArray(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + sealed.size)
    aad.copyInto(out, 0)
    nonce.copyInto(out, ORBU_CONTROL_HEADER_BYTES)
    sealed.copyInto(out, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
    return out
}

internal fun decodeOrbuNackPacket(
    sessionKey: ByteArray,
    expectedTokenBytes: ByteArray,
    packet: ByteArray,
    length: Int = packet.size,
): List<OrbuChunkRef>? {
    if (length < ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + ORBU_TAG_BYTES + 5 || length > packet.size) {
        return null
    }
    val flags = packet[6].toInt() and 0xFF
    if (
        packet[0] != 'O'.code.toByte() ||
        packet[1] != 'R'.code.toByte() ||
        packet[2] != 'B'.code.toByte() ||
        packet[3] != 'U'.code.toByte() ||
        (packet[4].toInt() and 0xFF) != ORBU_KIND_NACK ||
        (flags != 0 && flags != ORBU_NACK_FLAG_WIDE_INDEX) ||
        packet[7].toInt() != 0
    ) {
        return null
    }
    val count = packet[5].toInt() and 0xFF
    if (count !in 1..ORBU_MAX_NACK_ENTRIES) return null
    val wideIndex = flags == ORBU_NACK_FLAG_WIDE_INDEX
    val entryBytes = if (wideIndex) 6 else 5
    val aad = packet.copyOfRange(0, ORBU_CONTROL_HEADER_BYTES)
    val nonce = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
    val sealed = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES, length)
    val plain = runCatching { Crypto.openAead(sessionKey, nonce, aad, sealed) }.getOrNull() ?: return null
    if (plain.size != expectedTokenBytes.size + count * entryBytes) return null
    if (!plain.copyOfRange(0, expectedTokenBytes.size).contentEquals(expectedTokenBytes)) return null
    val buf = ByteBuffer.wrap(plain).order(ByteOrder.BIG_ENDIAN)
    val out = ArrayList<OrbuChunkRef>(count)
    var offset = expectedTokenBytes.size
    for (i in 0 until count) {
        val seq = buf.getInt(offset).toLong() and 0xFFFFFFFFL
        val idx = if (wideIndex) (buf.getShort(offset + 4).toInt() and 0xFFFF) else (plain[offset + 4].toInt() and 0xFF)
        if (idx >= ORBU_MAX_CHUNKS) return null
        out.add(OrbuChunkRef(frameSeq = seq, chunkIdx = idx))
        offset += entryBytes
    }
    return out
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
        ORBU_KIND_PROBE, ORBU_KIND_PONG, ORBU_KIND_CONTROL_ACK -> {
            if (packet[5].toInt() != 0 || packet[6].toInt() != 0 || packet[7].toInt() != 0) return null
            val aad = packet.copyOfRange(0, ORBU_CONTROL_HEADER_BYTES)
            val nonce = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
            val sealed = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES, length)
            val plain = runCatching { Crypto.openAead(sessionKey, nonce, aad, sealed) }.getOrNull() ?: return null
            OrbuDecodedPacket.Control(kind = kind, plaintext = plain)
        }
        ORBU_KIND_CONTROL -> {
            val flags = packet[5].toInt() and 0xFF
            if ((flags and ORBU_CONTROL_FLAG_REQUIRES_ACK.inv()) != 0 || packet[6].toInt() != 0 || packet[7].toInt() != 0) {
                return null
            }
            val aad = packet.copyOfRange(0, ORBU_CONTROL_HEADER_BYTES)
            val nonce = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
            val sealed = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES, length)
            val plain = runCatching { Crypto.openAead(sessionKey, nonce, aad, sealed) }.getOrNull() ?: return null
            OrbuDecodedPacket.DirectControl(flags = flags, plaintext = plain)
        }
        ORBU_KIND_MEDIA -> {
            if (length < ORBU_MEDIA_HEADER_BYTES + ORBU_NONCE_BYTES + ORBU_TAG_BYTES + 1) return null
            val hi = packet[7].toInt() and 0xFF
            val chunkIdx = (((hi ushr 4) and 0x0F) shl 8) or (packet[5].toInt() and 0xFF)
            val chunkCount = ((hi and 0x0F) shl 8) or (packet[6].toInt() and 0xFF)
            if (chunkCount !in 1..ORBU_MAX_CHUNKS || chunkIdx >= chunkCount) return null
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
        ORBU_KIND_AUDIO -> {
            if (
                length < ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + ORBU_TAG_BYTES + REMOTE_DESKTOP_AUDIO_HEADER_BYTES ||
                packet[5].toInt() != 0 ||
                packet[6].toInt() != 0 ||
                packet[7].toInt() != 0
            ) {
                return null
            }
            val aad = packet.copyOfRange(0, ORBU_CONTROL_HEADER_BYTES)
            val nonce = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
            val sealed = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES, length)
            val plain = runCatching { Crypto.openAead(sessionKey, nonce, aad, sealed) }.getOrNull() ?: return null
            if (!isRemoteDesktopAudioPacket(plain)) return null
            OrbuDecodedPacket.Audio(orbaPayload = plain)
        }
        ORBU_KIND_KCP -> {
            if (
                length < ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + ORBU_TAG_BYTES + 24 ||
                length > ORBU_MAX_DATAGRAM_BYTES ||
                packet[5].toInt() != 0 ||
                packet[6].toInt() != 0 ||
                packet[7].toInt() != 0
            ) {
                return null
            }
            val aad = packet.copyOfRange(0, ORBU_CONTROL_HEADER_BYTES)
            val nonce = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES, ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES)
            val sealed = packet.copyOfRange(ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES, length)
            val plain = runCatching { Crypto.openAead(sessionKey, nonce, aad, sealed) }.getOrNull() ?: return null
            if (plain.size < 24) return null
            OrbuDecodedPacket.Kcp(compoundKcp = plain)
        }
        else -> null
    }
}

internal class OrbuFrameReassembler(
    private val maxActiveFrames: Int = ORBU_MAX_ACTIVE_FRAMES,
    private val partialTtlMs: Long = REMOTE_DESKTOP_UDP_PARTIAL_TTL_MS,
) {
    private class PartialFrame(val chunkCount: Int, val createdAtMs: Long) {
        val chunks = arrayOfNulls<ByteArray>(chunkCount)
        val nackCounts = IntArray(chunkCount)
        val lastNackedAtMs = LongArray(chunkCount) { Long.MIN_VALUE / 2 }
        var lastChunkAtMs: Long = createdAtMs
        var keyHint: Boolean? = null
        var highestIdx = -1
        var receivedCount = 0
        var totalBytes = 0
    }

    private val lock = Any()
    private val active = LinkedHashMap<Long, PartialFrame>()
    private val completedHistory = ArrayDeque<Long>(64)
    private val completedSet = HashSet<Long>(64)
    private var latestFrameSeq: Long = -1L

    val activeFrameCount: Int
        get() = synchronized(lock) { active.size }

    fun clear() = synchronized(lock) {
        active.clear()
        completedHistory.clear()
        completedSet.clear()
        latestFrameSeq = -1L
    }

    fun dropOlderThan(frameSeq: Long) = synchronized(lock) {
        if (active.isEmpty()) return
        val iter = active.entries.iterator()
        while (iter.hasNext()) {
            if (iter.next().key < frameSeq) {
                iter.remove()
            }
        }
    }

    private fun evictExpiredLocked(nowMs: Long) {
        if (active.isEmpty()) return
        val iter = active.entries.iterator()
        while (iter.hasNext()) {
            val entry = iter.next()
            if (nowMs - entry.value.createdAtMs > partialTtlMs) {
                iter.remove()
            }
        }
    }

    private fun markCompletedLocked(seq: Long) {
        if (completedSet.add(seq)) {
            completedHistory.addLast(seq)
            while (completedHistory.size > 64) {
                val evicted = completedHistory.removeFirst()
                completedSet.remove(evicted)
            }
        }
    }

    fun offer(
        chunk: OrbuDecodedPacket.MediaChunk,
        nowMs: Long = System.nanoTime() / 1_000_000L,
    ): ByteArray? = synchronized(lock) {
        if (chunk.chunkCount < 1 || chunk.chunkIdx !in 0 until chunk.chunkCount) return null
        if (chunk.payload.isEmpty() || chunk.payload.size > REMOTE_DESKTOP_MAX_FRAME_BYTES) return null
        evictExpiredLocked(nowMs)
        if (chunk.frameSeq in completedSet) return null

        if (latestFrameSeq < 0L || chunk.frameSeq > latestFrameSeq) {
            latestFrameSeq = chunk.frameSeq
        }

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
            partial = PartialFrame(chunk.chunkCount, nowMs)
            active[chunk.frameSeq] = partial
        }
        partial.lastChunkAtMs = nowMs
        if (
            chunk.chunkIdx == 0 &&
            chunk.payload.size >= 6 &&
            chunk.payload[0] == 'O'.code.toByte() &&
            chunk.payload[1] == 'R'.code.toByte() &&
            chunk.payload[2] == 'B'.code.toByte() &&
            chunk.payload[3] == 'D'.code.toByte()
        ) {
            partial.keyHint = (chunk.payload[5].toInt() and 0xFF) == 1
        }

        if (chunk.chunkIdx > partial.highestIdx) {
            partial.highestIdx = chunk.chunkIdx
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

    fun drainPendingNacks(
        nowMs: Long = System.nanoTime() / 1_000_000L,
        minRetryGapMs: Long = 25L,
        waitingForKeyframe: Boolean = false,
    ): List<OrbuChunkRef> = synchronized(lock) {
        evictExpiredLocked(nowMs)
        if (active.isEmpty()) return emptyList()
        val out = ArrayList<OrbuChunkRef>()
        for ((seq, partial) in active.entries) {
            if (waitingForKeyframe && partial.keyHint == false) {
                continue
            }
            val missingTotal = partial.chunkCount - partial.receivedCount
            if (missingTotal <= 0) continue
            val newerArrived = latestFrameSeq > seq && (latestFrameSeq - seq) <= 12L
            val maxRecoverableMissing = if (partial.chunkCount > 24) {
                minOf(192, maxOf(32, kotlin.math.ceil(partial.chunkCount * 0.3).toInt()))
            } else {
                16
            }
            if (newerArrived && missingTotal > maxRecoverableMissing) continue
            val tailReceived = partial.chunks[partial.chunkCount - 1] != null
            val tailStalled = (nowMs - partial.lastChunkAtMs) >= REMOTE_DESKTOP_UDP_TAIL_NACK_WAIT_MS
            val scanLimit = if (newerArrived || tailReceived || tailStalled) {
                partial.chunkCount - 1
            } else {
                partial.highestIdx - 1
            }
            if (scanLimit < 0) continue
            for (idx in 0..scanLimit) {
                if (partial.chunks[idx] != null) continue
                if (partial.nackCounts[idx] >= ORBU_MAX_CHUNK_RETRANSMITS) continue
                if (nowMs - partial.lastNackedAtMs[idx] < minRetryGapMs) continue
                partial.nackCounts[idx] += 1
                partial.lastNackedAtMs[idx] = nowMs
                out.add(OrbuChunkRef(frameSeq = seq, chunkIdx = idx))
                if (out.size >= ORBU_MAX_NACK_ENTRIES * 3) return out
            }
        }
        out
    }

    fun hasOlderIncompleteFrame(frameSeq: Long): Boolean = synchronized(lock) {
        active.keys.any { seq -> seq < frameSeq && (frameSeq - seq) <= REMOTE_DESKTOP_UDP_MAX_HELD_FRAMES.toLong() }
    }

    fun hasActiveKeyframeInProgress(nowMs: Long = System.nanoTime() / 1_000_000L): Boolean = synchronized(lock) {
        evictExpiredLocked(nowMs)
        active.values.any { partial ->
            val maybeKey = partial.keyHint == true || (partial.keyHint == null && partial.chunkCount >= 4)
            maybeKey && (nowMs - partial.lastChunkAtMs) < 110L && (nowMs - partial.createdAtMs) < 850L
        }
    }

    fun hasStuckIncompleteFrame(
        thresholdMs: Long,
        nowMs: Long = System.nanoTime() / 1_000_000L,
    ): Boolean = synchronized(lock) {
        evictExpiredLocked(nowMs)
        active.values.any { partial -> (nowMs - partial.createdAtMs) >= thresholdMs }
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
    if (a == 28 || (a == 198 && (b == 18 || b == 19))) return null // Fake-IP proxy TUN (198.18.0.0/15 & 28.0.0.0/8)
    if ((a == 192 && b == 168) || a == 10) return 1
    if (a == 172 && b in 16..31) return 2
    if (a == 100 && b in 64..127) return 3 // Tailscale / WireGuard CGNAT
    return 5
}

/**
 * Rejects non-routable / proxy-hijacked Global-range IPv6 prefixes (`2001:0::/32` Teredo,
 * `2001:2::/48` RFC 5180 Benchmarking / Clash & Sing-box Fake-IPv6, `2001:db8::/32` Documentation,
 * `2002::/16` deprecated 6to4, `100::/64` Discard, `64:ff9b::/32` NAT64).
 */
internal fun isBogusOrFakeGlobalIpv6(address: String): Boolean {
    val clean = address.trim().removePrefix("/").substringBefore('%')
    if (!clean.contains(':')) return true
    val bytes = runCatching {
        val parsed = InetAddress.getByName(clean)
        if (parsed is Inet6Address) parsed.address else null
    }.getOrNull() ?: return true
    if (bytes.size != 16) return true
    val b0 = bytes[0].toInt() and 0xFF
    val b1 = bytes[1].toInt() and 0xFF
    val b2 = bytes[2].toInt() and 0xFF
    val b3 = bytes[3].toInt() and 0xFF
    val b4 = bytes[4].toInt() and 0xFF
    val b5 = bytes[5].toInt() and 0xFF
    if (b0 == 0x20 && b1 == 0x01) {
        if (b2 == 0x00 && b3 == 0x00) return true // Teredo 2001:0::/32
        if (b2 == 0x00 && b3 == 0x02 && b4 == 0x00 && b5 == 0x00) return true // Fake-IPv6 2001:2::/48
        if (b2 == 0x0D && b3 == 0xB8) return true // Documentation 2001:db8::/32
    }
    if (b0 == 0x20 && b1 == 0x02) return true // 6to4 2002::/16
    if (
        b0 == 0x01 && b1 == 0x00 &&
        b2 == 0 && b3 == 0 && b4 == 0 && b5 == 0 &&
        (bytes[6].toInt() and 0xFF) == 0 &&
        (bytes[7].toInt() and 0xFF) == 0
    ) {
        return true // Discard 100::/64
    }
    if (b0 == 0x00 && b1 == 0x64 && b2 == 0xFF && b3 == 0x9B) return true // NAT64 64:ff9b::
    return false
}

internal fun remoteDesktopCandidatePriorityRank(address: String): Int {
    val trimmed = address.trim().removePrefix("/").substringBefore('%')
    val clean = if (trimmed.lowercase().startsWith("::ffff:")) trimmed.substring(7) else trimmed
    if (clean.contains(':')) {
        val lower = clean.lowercase()
        if (lower == "::1") return 0
        if (lower.startsWith("fd7a:115c:a1e0:")) return 3
        if (isBogusOrFakeGlobalIpv6(lower)) return 99
        if (lower.startsWith("2") || lower.startsWith("3")) return 2
        return 99
    }
    return classifyRemoteDesktopUdpIpv4(clean, allowLoopback = true) ?: 99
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
            if (
                lower == "::" ||
                lower.startsWith("fe8") ||
                lower.startsWith("fe9") ||
                lower.startsWith("fea") ||
                lower.startsWith("feb") ||
                lower.startsWith("ff") ||
                lower.startsWith("::ffff:")
            ) {
                return@forEachIndexed
            }
            if (lower == "::1") {
                if (!allowLoopback) return@forEachIndexed
                0
            } else if (lower.startsWith("fd7a:115c:a1e0:")) {
                3
            } else if (lower.startsWith("fc") || lower.startsWith("fd")) {
                return@forEachIndexed
            } else if (isBogusOrFakeGlobalIpv6(lower)) {
                return@forEachIndexed
            } else if (lower.startsWith("2") || lower.startsWith("3")) {
                2
            } else {
                return@forEachIndexed
            }
        }
        val isIpv6 = addr.contains(':')
        ranked.add(
            Ranked(
                candidate = cand.copy(address = addr, family = if (isIpv6) "ipv6" else "ipv4"),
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

private fun isMobileVpnOrTunInterfaceName(ifaceName: String): Boolean {
    val lower = ifaceName.trim().lowercase()
    return lower.startsWith("tun") ||
        lower.startsWith("utun") ||
        lower.startsWith("tap") ||
        lower.startsWith("ppp") ||
        lower.startsWith("ipsec") ||
        lower.contains("wireguard") ||
        lower == "wg" ||
        lower.startsWith("wg") ||
        lower.contains("tailscale") ||
        lower.contains("zerotier") ||
        lower.startsWith("zt")
}

private fun isMobileProxyTunInterfaceNameOnly(ifaceName: String): Boolean {
    val lower = ifaceName.trim().lowercase()
    return lower == "meta" ||
        lower.contains("mihomo") ||
        lower.contains("clash") ||
        lower.contains("sing-box") ||
        lower.contains("singbox") ||
        lower.contains("surge") ||
        lower.contains("shadowrocket") ||
        lower.contains("v2ray") ||
        lower.contains("xray") ||
        lower.contains("nekobox") ||
        lower.contains("karing")
}

private fun isMobileFakeBenchmarkingIpv6(address: String): Boolean {
    val clean = address.trim().removePrefix("/").substringBefore('%')
    if (!clean.contains(':')) return false
    val bytes = runCatching {
        val parsed = InetAddress.getByName(clean)
        if (parsed is Inet6Address) parsed.address else null
    }.getOrNull() ?: return false
    if (bytes.size != 16) return false
    return (bytes[0].toInt() and 0xFF) == 0x20 &&
        (bytes[1].toInt() and 0xFF) == 0x01 &&
        (bytes[2].toInt() and 0xFF) == 0x00 &&
        (bytes[3].toInt() and 0xFF) == 0x02 &&
        (bytes[4].toInt() and 0xFF) == 0x00 &&
        (bytes[5].toInt() and 0xFF) == 0x00
}

private fun isMobileProxyTunAddress(ifaceName: String, ip: String): Boolean {
    if (isMobileProxyTunInterfaceNameOnly(ifaceName)) return true
    val lower = ifaceName.trim().lowercase()
    val lowerIp = ip.trim().lowercase()
    if (lowerIp.startsWith("28.") || lowerIp.startsWith("198.18.") || lowerIp.startsWith("198.19.")) return true
    if (lowerIp.startsWith("fdfe:dcba:")) return true
    if (isMobileVpnOrTunInterfaceName(lower)) {
        if (lowerIp.startsWith("172.19.0.")) return true
        if (lowerIp.contains(':') && isMobileFakeBenchmarkingIpv6(lowerIp)) return true
    }
    return false
}

internal fun discoverLocalUdpCandidates(
    port: Int,
    overlayPort: Int = 0,
    ipv6Port: Int = 0,
): List<RemoteDesktopUdpCandidate> {
    if (port !in 1..65_535 && overlayPort !in 1..65_535 && ipv6Port !in 1..65_535) return emptyList()
    val rawCandidates = ArrayList<RemoteDesktopUdpCandidate>()
    val allIfaces = runCatching {
        NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
    }.getOrDefault(emptyList())
    if (allIfaces.isEmpty()) return emptyList()

    val proxyTunIfNames = HashSet<String>()
    for (nif in allIfaces) {
        val up = runCatching { nif.isUp && !nif.isLoopback }.getOrDefault(false)
        if (!up) continue
        val ifName = nif.name.orEmpty()
        if (isMobileProxyTunInterfaceNameOnly(ifName)) {
            proxyTunIfNames.add(ifName)
            continue
        }
        val addrs = nif.inetAddresses
        while (addrs.hasMoreElements()) {
            val addr = addrs.nextElement() ?: continue
            val host = addr.hostAddress?.substringBefore('%') ?: continue
            if (isMobileProxyTunAddress(ifName, host)) {
                proxyTunIfNames.add(ifName)
                break
            }
        }
    }

    for (nif in allIfaces) {
        if (rawCandidates.size >= 32) break
        val up = runCatching { nif.isUp && !nif.isLoopback }.getOrDefault(false)
        if (!up) continue
        val ifName = nif.name.orEmpty()
        if (ifName in proxyTunIfNames) continue
        val isVpnIf = isMobileVpnOrTunInterfaceName(ifName)
        val v6List = ArrayList<RemoteDesktopUdpCandidate>()
        val addrs = nif.inetAddresses
        while (addrs.hasMoreElements() && rawCandidates.size < 32) {
            val addr = addrs.nextElement() ?: continue
            if (addr.isLoopbackAddress || addr.isAnyLocalAddress || addr.isLinkLocalAddress || addr.isMulticastAddress) {
                continue
            }
            when (addr) {
                is Inet4Address -> {
                    val host = addr.hostAddress ?: continue
                    if (isMobileProxyTunAddress(ifName, host)) continue
                    val chosenPort = if (isVpnIf && overlayPort in 1..65_535) overlayPort else port
                    if (chosenPort in 1..65_535) {
                        rawCandidates.add(RemoteDesktopUdpCandidate(address = host, port = chosenPort, family = "ipv4"))
                    }
                }
                is Inet6Address -> {
                    val raw = addr.hostAddress ?: continue
                    val clean = raw.substringBefore('%')
                    if (clean.isNotBlank() && !isMobileProxyTunAddress(ifName, clean)) {
                        val baseV6Port = if (ipv6Port in 1..65_535) ipv6Port else port
                        val chosenPort = if ((isVpnIf || isTailscaleOverlayTarget(clean)) && overlayPort in 1..65_535) overlayPort else baseV6Port
                        if (chosenPort in 1..65_535) {
                            v6List.add(RemoteDesktopUdpCandidate(address = clean, port = chosenPort, family = "ipv6"))
                        }
                    }
                }
            }
        }
        if (v6List.size <= 2) {
            rawCandidates.addAll(v6List)
        } else {
            val picked = HashSet<String>()
            fun addV6(c: RemoteDesktopUdpCandidate) {
                if (picked.add("${c.address}|${c.port}")) rawCandidates.add(c)
            }
            addV6(v6List.last())
            addV6(v6List.first())
            for (c in v6List) if (c.address.contains("::")) addV6(c)
            for (c in v6List) addV6(c)
        }
    }
    return rankRemoteDesktopUdpCandidates(rawCandidates, allowLoopback = false, maxCount = 16)
}

// ── Minimal RFC 5389 STUN Binding Codec for Same-Socket China `srflx` & NAT Delta Detection ──

private const val STUN_MAGIC_COOKIE_INT = 0x2112A442
private val ORBIS_RELAY_STUN_PORTS = listOf(34780, 34781)
private val CHINA_MAINLAND_STUN_HOSTS = listOf(
    "stun.miwifi.com" to 3478,
    "stun.chat.bilibili.com" to 3478,
    "stun.hitv.com" to 3478,
    "stun.douyucdn.cn" to 18000,
)

internal fun relayMobileStunHosts(relayUrl: String?): List<Pair<String, Int>> {
    val out = ArrayList<Pair<String, Int>>(3)
    val raw = relayUrl?.trim().orEmpty()
    if (raw.isNotEmpty()) {
        val host = runCatching { java.net.URI(raw).host?.trim('[', ']') }.getOrNull().orEmpty()
        val lower = host.lowercase()
        val isLoopback = lower.isEmpty() || lower == "localhost" || lower == "::1" || lower == "0.0.0.0" || lower.startsWith("127.")
        if (!isLoopback) {
            for (p in ORBIS_RELAY_STUN_PORTS) {
                out.add(host to p)
            }
        }
    }
    if (out.size < 2) {
        out.add("stun.cloudflare.com" to 3478)
    }
    return out
}

internal fun isStunBindingDatagram(buf: ByteArray, length: Int = buf.size): Boolean {
    if (length < 20 || length > buf.size) return false
    if ((buf[0].toInt() and 0xC0) != 0) return false
    return ByteBuffer.wrap(buf, 4, 4).order(ByteOrder.BIG_ENDIAN).int == STUN_MAGIC_COOKIE_INT
}

internal fun encodeStunBindingRequestDatagram(txId: ByteArray = Crypto.randomBytes(12)): Pair<ByteArray, String> {
    require(txId.size == 12) { "STUN txId must be 12 bytes" }
    val out = ByteArray(20)
    ByteBuffer.wrap(out).order(ByteOrder.BIG_ENDIAN).apply {
        putShort(0, 0x0001)
        putShort(2, 0)
        putInt(4, STUN_MAGIC_COOKIE_INT)
    }
    txId.copyInto(out, 8)
    val hex = txId.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    return out to hex
}

internal fun decodeStunBindingResponseDatagram(
    buf: ByteArray,
    length: Int = buf.size,
): Triple<String, String, Int>? {
    if (!isStunBindingDatagram(buf, length)) return null
    val bb = ByteBuffer.wrap(buf, 0, length).order(ByteOrder.BIG_ENDIAN)
    val msgType = bb.getShort(0).toInt() and 0xFFFF
    val msgLen = bb.getShort(2).toInt() and 0xFFFF
    if (msgType != 0x0101 || 20 + msgLen > length) return null
    val txBytes = buf.copyOfRange(8, 20)
    val txHex = txBytes.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    val cookieBytes = byteArrayOf(0x21, 0x12, 0xA4.toByte(), 0x42)

    var fallback: Triple<String, String, Int>? = null
    var offset = 20
    val end = 20 + msgLen
    while (offset + 4 <= end) {
        val attrType = bb.getShort(offset).toInt() and 0xFFFF
        val attrLen = bb.getShort(offset + 2).toInt() and 0xFFFF
        val valStart = offset + 4
        val valEnd = valStart + attrLen
        if (valEnd > end) break
        if ((attrType == 0x0020 || attrType == 0x0001) && attrLen >= 8) {
            val isXor = attrType == 0x0020
            val family = buf[valStart + 1].toInt() and 0xFF
            val rawPort = bb.getShort(valStart + 2).toInt() and 0xFFFF
            val port = if (isXor) (rawPort xor (STUN_MAGIC_COOKIE_INT ushr 16)) and 0xFFFF else rawPort
            if (port in 1..65_535 && family == 0x01) {
                val octets = IntArray(4) { i ->
                    val b = buf[valStart + 4 + i].toInt() and 0xFF
                    if (isXor) b xor (cookieBytes[i].toInt() and 0xFF) else b
                }
                val ip = "${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}"
                val res = Triple(txHex, ip, port)
                if (isXor) return res
                if (fallback == null) fallback = res
            }
        }
        offset = valStart + ((attrLen + 3) and -4)
    }
    return fallback
}

internal fun extractMobileStunHostFromServerKey(serverKey: String?): String? {
    if (serverKey.isNullOrBlank()) return null
    val lastSeg = serverKey.substringAfterLast('|').trim()
    if (lastSeg.isEmpty()) return null
    val colonIdx = lastSeg.lastIndexOf(':')
    val host = (if (colonIdx > 0) lastSeg.substring(0, colonIdx) else lastSeg).trim().lowercase()
    return host.ifEmpty { null }
}

internal fun classifyMobileStunSamples(
    samples: List<Pair<String, Int>>,
    serverKeys: List<String?> = emptyList(),
): Pair<String, Int?> {
    if (samples.size < 2) return "unknown" to null
    val (ip0, p0) = samples[0]
    if (samples.any { it.first != ip0 }) return "hard_sym" to null
    if (samples.all { it.second == p0 }) return "cone" to null
    if (serverKeys.isNotEmpty()) {
        val byHost = HashMap<String, HashMap<String, Int>>()
        for (idx in samples.indices) {
            val srvKey = serverKeys.getOrNull(idx) ?: continue
            val host = extractMobileStunHostFromServerKey(srvKey) ?: continue
            val entries = byHost.getOrPut(host) { HashMap() }
            if (entries.any { (otherKey, otherPort) -> otherKey != srvKey && otherPort == samples[idx].second }) {
                return "easy_sym" to 0
            }
            entries[srvKey] = samples[idx].second
        }
    }
    var firstDelta = 0
    for (i in 1 until samples.size) {
        val step = samples[i].second - samples[i - 1].second
        if (step == 0) continue
        if (kotlin.math.abs(step) > 16) return "hard_sym" to null
        if (firstDelta == 0) {
            firstDelta = step
        } else if ((firstDelta > 0) != (step > 0)) {
            return "hard_sym" to null
        }
    }
    return if (firstDelta != 0) ("easy_sym" to firstDelta) else ("hard_sym" to null)
}

internal fun mobileBirthdayOpenerTtlForStage(stage: String, refreshPass: Int = 0, useShortTtl: Boolean = true): Int {
    if (!useShortTtl) return 64
    return when (stage) {
        "wave1" -> 3
        "wave2" -> 5
        "refresh" -> if (refreshPass <= 1) 7 else 64
        else -> 64
    }
}

internal fun buildMobileBirthdayScanPorts(
    basePorts: List<Int> = emptyList(),
    excludedPorts: Set<Int> = emptySet(),
    maxProbes: Int = 2_496,
    seed: Int? = null,
): IntArray {
    val limit = maxProbes.coerceIn(0, 8_192)
    if (limit == 0) return IntArray(0)

    val isExcluded = BooleanArray(65_536)
    isExcluded[4_500] = true
    for (p in excludedPorts) {
        if (p in 1024..65_535) isExcluded[p] = true
    }

    val validBases = ArrayList<Int>(6)
    for (rawBase in basePorts) {
        if (rawBase !in 1024..65_535) continue
        if (rawBase !in validBases) {
            validBases.add(rawBase)
            if (validBases.size >= 6) break
        }
    }

    val isEmitted = BooleanArray(65_536)
    val out = IntArray(limit)
    var outLen = 0
    fun tryEmit(port: Int) {
        if (outLen >= limit || port !in 1024..65_535) return
        if (isExcluded[port] || isEmitted[port]) return
        isEmitted[port] = true
        out[outLen] = port
        outLen += 1
    }

    if (validBases.isNotEmpty()) {
        val primaryBase = validBases[0]
        val blockStart = maxOf(1024, primaryBase and 0xff00)
        val blockEnd = minOf(65_535, (primaryBase and 0xff00) + 255)
        for (step in 0..255) {
            if (outLen >= limit) break
            val plus = primaryBase + step
            if (plus in blockStart..blockEnd) tryEmit(plus)
            if (step > 0) {
                val minus = primaryBase - step
                if (minus in blockStart..blockEnd) tryEmit(minus)
            }
        }
        for (bIdx in 1 until validBases.size) {
            if (outLen >= limit) break
            val extraBase = validBases[bIdx]
            val bStart = maxOf(1024, extraBase and 63.inv())
            val bEnd = minOf(65_535, (extraBase and 63.inv()) + 63)
            for (step in 0..63) {
                if (outLen >= limit) break
                val plus = extraBase + step
                if (plus in bStart..bEnd) tryEmit(plus)
                if (step > 0) {
                    val minus = extraBase - step
                    if (minus in bStart..bEnd) tryEmit(minus)
                }
            }
        }
    }

    var rng = seed ?: java.security.SecureRandom().nextInt()
    if (rng == 0) rng = -0x61c88647
    fun nextRand(bound: Int): Int {
        var x = rng
        x = x xor (x shl 13)
        x = x xor (x ushr 17)
        x = x xor (x shl 5)
        rng = x
        return ((x.toLong() and 0xffff_ffffL) % bound.toLong()).toInt()
    }

    val stride = 64
    val bucketCount = 1_008
    val phase1 = nextRand(stride)
    val phase2 = (phase1 + 32) and 63
    val phase3 = (phase1 + 16) and 63

    fun emitBucketPhase(bucketIdx: Int, phase: Int) {
        if (outLen >= limit) return
        val bucketBase = 1024 + bucketIdx * stride
        if (isEmitted[bucketBase + phase]) return
        for (d in 0 until stride) {
            val cand = bucketBase + ((phase + d) and 63)
            if (!isExcluded[cand] && !isEmitted[cand]) {
                tryEmit(cand)
                return
            }
        }
    }

    if (validBases.isNotEmpty() && outLen < limit) {
        for (phase in intArrayOf(phase1, phase2)) {
            for (delta in 1..24) {
                if (outLen >= limit) break
                for (rawBase in validBases) {
                    if (outLen >= limit) break
                    val baseBucket = (rawBase - 1024) shr 6
                    if (baseBucket + delta < bucketCount) emitBucketPhase(baseBucket + delta, phase)
                    if (baseBucket - delta >= 0) emitBucketPhase(baseBucket - delta, phase)
                }
            }
        }
    }

    val buckets = IntArray(bucketCount) { it }
    for (phase in intArrayOf(phase1, phase2, phase3)) {
        if (outLen >= limit) break
        for (i in 0 until bucketCount - 1) {
            val j = i + nextRand(bucketCount - i)
            val tmp = buckets[i]
            buckets[i] = buckets[j]
            buckets[j] = tmp
        }
        for (idx in 0 until bucketCount) {
            if (outLen >= limit) break
            emitBucketPhase(buckets[idx], phase)
        }
    }

    if (outLen < limit) {
        val pool = IntArray(64_512)
        var poolLen = 0
        for (port in 1024..65_535) {
            if (!isExcluded[port] && !isEmitted[port]) {
                pool[poolLen] = port
                poolLen += 1
            }
        }
        var randomCursor = 0
        while (outLen < limit && randomCursor < poolLen) {
            val pickIdx = randomCursor + nextRand(poolLen - randomCursor)
            val chosen = pool[pickIdx]
            pool[pickIdx] = pool[randomCursor]
            randomCursor += 1
            isEmitted[chosen] = true
            out[outLen] = chosen
            outLen += 1
        }
    }

    return if (outLen == out.size) out else out.copyOf(outLen)
}

private val mobileStunDnsCache = java.util.concurrent.ConcurrentHashMap<String, Pair<String, Long>>()

private fun isUsablePublicOrLanIpv4(ip: String): Boolean =
    classifyRemoteDesktopUdpIpv4(ip, allowLoopback = false) != null

private fun resolveNonFakeStunAddress(
    host: String,
    resolveOnPhysicalNetwork: ((String) -> InetAddress?)? = null,
): InetAddress? {
    if (host.all { it.isDigit() || it == '.' }) {
        return if (isUsablePublicOrLanIpv4(host)) runCatching { InetAddress.getByName(host) }.getOrNull() else null
    }
    val now = System.currentTimeMillis()
    mobileStunDnsCache[host]?.let { (cachedIp, exp) ->
        if (exp > now) {
            return runCatching { InetAddress.getByName(cachedIp) }.getOrNull()
        }
    }
    // 1. Prefer physical non-VPN Network DNS resolver when available
    val physAddr = runCatching { resolveOnPhysicalNetwork?.invoke(host) }.getOrNull()
    val physIp = physAddr?.hostAddress
    if (physAddr != null && physIp != null && isUsablePublicOrLanIpv4(physIp) && !physIp.startsWith("28.")) {
        mobileStunDnsCache[host] = physIp to (now + 600_000L)
        return physAddr
    }
    // 2. Try OS default DNS if not Fake-IP (`198.18.0.0/15` or `28.0.0.0/8`)
    val osAddr = runCatching { InetAddress.getByName(host) }.getOrNull()
    val osIp = osAddr?.hostAddress
    if (osAddr != null && osIp != null && isUsablePublicOrLanIpv4(osIp) && !osIp.startsWith("28.")) {
        mobileStunDnsCache[host] = osIp to (now + 600_000L)
        return osAddr
    }
    // 3. Concurrent domestic (`223.5.5.5`) + global (`1.1.1.1`) JSON DoH fallback over TLS:443 to bypass Fake-IP `any:53` hijacking worldwide
    val latch = java.util.concurrent.CountDownLatch(1)
    val winnerRef = java.util.concurrent.atomic.AtomicReference<String?>(null)
    val finished = java.util.concurrent.atomic.AtomicInteger(0)
    val dohHosts = listOf("223.5.5.5", "1.1.1.1", "223.6.6.6")
    for (dohHost in dohHosts) {
        Thread {
            val dohIp = runCatching {
                val endpoint = listOf("ht", "tps", ":", "/", "/", dohHost, "/resolve?name=", java.net.URLEncoder.encode(host, "UTF-8"), "&type=1").joinToString("")
                val conn = (java.net.URL(endpoint).openConnection() as java.net.HttpURLConnection).apply {
                    connectTimeout = 1_100
                    readTimeout = 1_100
                    setRequestProperty("Accept", "application/dns-json")
                }
                try {
                    if (conn.responseCode != 200) null
                    else {
                        val body = conn.inputStream.bufferedReader().use { it.readText() }
                        val root = kotlinx.serialization.json.Json.parseToJsonElement(body) as? JsonObject
                        val answers = root?.get("Answer") as? JsonArray
                        answers?.firstNotNullOfOrNull { el ->
                            val obj = el as? JsonObject ?: return@firstNotNullOfOrNull null
                            val t = (obj["type"] as? JsonPrimitive)?.intOrNull
                            val d = (obj["data"] as? JsonPrimitive)?.contentOrNull
                            if (t == 1 && d != null && isUsablePublicOrLanIpv4(d)) d else null
                        }
                    }
                } finally {
                    conn.disconnect()
                }
            }.getOrNull()
            if (dohIp != null && winnerRef.compareAndSet(null, dohIp)) {
                latch.countDown()
            } else if (finished.incrementAndGet() >= dohHosts.size) {
                latch.countDown()
            }
        }.apply { isDaemon = true }.start()
    }
    runCatching { latch.await(1_250, java.util.concurrent.TimeUnit.MILLISECONDS) }
    val dohWinner = winnerRef.get()
    if (dohWinner != null) {
        mobileStunDnsCache[host] = dohWinner to (now + 600_000L)
        return runCatching { InetAddress.getByName(dohWinner) }.getOrNull()
    }
    return null
}

internal fun hasActiveVpnTransport(context: android.content.Context): Boolean {
    return runCatching {
        val cm = context.getSystemService(android.net.ConnectivityManager::class.java)
        if (cm != null) {
            val activeCaps = cm.activeNetwork?.let { cm.getNetworkCapabilities(it) }
            if (
                activeCaps != null &&
                (activeCaps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_VPN) ||
                    !activeCaps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_VPN))
            ) {
                return@runCatching true
            }
            if (
                cm.allNetworks.any { net ->
                    cm.getNetworkCapabilities(net)?.hasTransport(android.net.NetworkCapabilities.TRANSPORT_VPN) == true
                }
            ) {
                return@runCatching true
            }
        }
        val ifaces = NetworkInterface.getNetworkInterfaces()
        while (ifaces != null && ifaces.hasMoreElements()) {
            val nif = ifaces.nextElement() ?: continue
            val up = runCatching { nif.isUp && !nif.isLoopback }.getOrDefault(false)
            if (up && isMobileVpnOrTunInterfaceName(nif.name.orEmpty())) {
                return@runCatching true
            }
        }
        false
    }.getOrDefault(false)
}

private fun networkHasUsableGlobalIpv6(
    cm: android.net.ConnectivityManager,
    net: android.net.Network,
): Boolean {
    val lp = runCatching { cm.getLinkProperties(net) }.getOrNull() ?: return false
    val ifName = lp.interfaceName.orEmpty()
    if (isMobileProxyTunInterfaceNameOnly(ifName)) return false
    return lp.linkAddresses.any { la ->
        val addr = la.address
        if (addr !is Inet6Address || addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isMulticastAddress) {
            false
        } else {
            val clean = addr.hostAddress?.substringBefore('%')?.lowercase().orEmpty()
            clean.isNotBlank() &&
                !clean.startsWith("fc") &&
                !clean.startsWith("fd") &&
                !clean.startsWith("::ffff:") &&
                (clean.startsWith("2") || clean.startsWith("3")) &&
                !isBogusOrFakeGlobalIpv6(clean)
        }
    }
}

internal fun findBestPhysicalNetwork(context: android.content.Context): android.net.Network? {
    return runCatching {
        val cm = context.getSystemService(android.net.ConnectivityManager::class.java) ?: return null
        cm.allNetworks.mapNotNull { net ->
            val caps = cm.getNetworkCapabilities(net) ?: return@mapNotNull null
            if (
                !caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_VPN) ||
                !caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
            ) {
                return@mapNotNull null
            }
            val validatedPenalty = if (caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED)) 0 else 10
            val transportScore = when {
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET) -> 0
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) -> 1
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR) -> 2
                else -> 3
            }
            (validatedPenalty + transportScore) to net
        }.minByOrNull { it.first }?.second
    }.getOrNull()
}

internal fun findSecondaryPhysicalIpv6Network(
    context: android.content.Context,
    vpnActiveHint: Boolean? = null,
): android.net.Network? {
    return runCatching {
        val cm = context.getSystemService(android.net.ConnectivityManager::class.java) ?: return null
        val vpnActive = vpnActiveHint ?: hasActiveVpnTransport(context)
        val primary = findBestPhysicalNetwork(context)
        if (primary != null && networkHasUsableGlobalIpv6(cm, primary)) {
            return null
        }
        cm.allNetworks.mapNotNull { net ->
            if (net == primary) return@mapNotNull null
            val caps = cm.getNetworkCapabilities(net) ?: return@mapNotNull null
            // Avoid silently binding metered 5G cellular data when the user is on normal non-VPN Wi-Fi;
            // only recruit a metered secondary physical IPv6 network when an active VPN tunnel hijacks routing
            // (or when the secondary physical network itself is unmetered, e.g. Ethernet + Wi-Fi).
            val unmetered = caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            if (
                (!vpnActive && !unmetered) ||
                !caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_VPN) ||
                !caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET) ||
                !networkHasUsableGlobalIpv6(cm, net)
            ) {
                return@mapNotNull null
            }
            val validatedPenalty = if (caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED)) 0 else 10
            val transportScore = when {
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET) -> 0
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) -> 1
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR) -> 2
                else -> 3
            }
            (validatedPenalty + transportScore) to net
        }.minByOrNull { it.first }?.second
    }.getOrNull()
}

private data class CachedPhysicalNetworkSnapshot(
    val expiresAtNs: Long,
    val vpnActive: Boolean,
    val bestPhysicalNetwork: android.net.Network?,
    val secondaryIpv6Network: android.net.Network?,
)

@Volatile
private var cachedPhysicalNetSnapshot: CachedPhysicalNetworkSnapshot? = null
private val physicalNetCacheLock = Any()

/**
 * Monotonic `1,500ms` cache around `(hasActiveVpnTransport, findBestPhysicalNetwork, findSecondaryPhysicalIpv6Network)`
 * so opening 96–192 Birthday auxiliary `DatagramChannel`s executes at most 1 `ConnectivityManager` / `getifaddrs`
 * inspection instead of stalling `5.5s` on 96–192 sequential Binder + `NetworkInterface.getNetworkInterfaces()` sweeps.
 */
private fun resolveCachedPhysicalNetworkSnapshot(
    context: android.content.Context,
    ttlNs: Long = 1_500_000_000L,
): CachedPhysicalNetworkSnapshot {
    val now = System.nanoTime()
    cachedPhysicalNetSnapshot?.let { snap ->
        if (now < snap.expiresAtNs) return snap
    }
    synchronized(physicalNetCacheLock) {
        val nowLocked = System.nanoTime()
        cachedPhysicalNetSnapshot?.let { snap ->
            if (nowLocked < snap.expiresAtNs) return snap
        }
        val vpn = hasActiveVpnTransport(context)
        val best = if (vpn) findBestPhysicalNetwork(context) else null
        val secV6 = findSecondaryPhysicalIpv6Network(context, vpnActiveHint = vpn)
        return CachedPhysicalNetworkSnapshot(
            expiresAtNs = nowLocked + ttlNs,
            vpnActive = vpn,
            bestPhysicalNetwork = best,
            secondaryIpv6Network = secV6,
        ).also {
            cachedPhysicalNetSnapshot = it
        }
    }
}

/**
 * Only binds UDP sockets to a specific physical `NET_CAPABILITY_NOT_VPN` network when
 * an active `TRANSPORT_VPN` tunnel exists on the device. On standard non-VPN devices, returns `false`
 * in O(1) via `resolveCachedPhysicalNetworkSnapshot` so all 96 auxiliary channels bind in `< 70ms`.
 */
internal fun bindUdpSocketToPhysicalNetwork(context: android.content.Context, socket: DatagramSocket): Boolean {
    return runCatching {
        val snap = resolveCachedPhysicalNetworkSnapshot(context)
        if (!snap.vpnActive) return false
        val chosen = snap.bestPhysicalNetwork ?: return false
        val boundDirect = runCatching {
            chosen.bindSocket(socket)
            true
        }.getOrDefault(false)
        if (boundDirect) return true
        val boundPfd = if (android.os.Build.VERSION.SDK_INT >= 29) {
            runCatching {
                android.os.ParcelFileDescriptor.fromDatagramSocket(socket)?.use { pfd ->
                    chosen.bindSocket(pfd.fileDescriptor)
                    true
                } ?: false
            }.getOrDefault(false)
        } else {
            false
        }
        if (boundPfd) return true
        val ch = socket.channel ?: return false
        val rawFd = runCatching {
            ch.javaClass.getDeclaredMethod("getFD").apply { isAccessible = true }.invoke(ch) as? java.io.FileDescriptor
        }.getOrNull() ?: runCatching {
            ch.javaClass.getDeclaredField("fd").apply { isAccessible = true }.get(ch) as? java.io.FileDescriptor
        }.getOrNull() ?: return false
        chosen.bindSocket(rawFd)
        true
    }.getOrDefault(false)
}

/**
 * When VPN is active and the primary physical network (e.g. IPv4-only Wi-Fi) lacks Global IPv6
 * while a secondary physical network (e.g. 5G Cellular) has Global IPv6, binds an auxiliary UDP
 * socket directly to that IPv6 physical network so Global IPv6 hole-punching bypasses CGNAT & VPN!
 */
internal fun bindSecondaryPhysicalIpv6UdpSocket(context: android.content.Context, socket: DatagramSocket): Boolean {
    return runCatching {
        val ipv6Net = resolveCachedPhysicalNetworkSnapshot(context).secondaryIpv6Network ?: return false
        ipv6Net.bindSocket(socket)
        true
    }.getOrDefault(false)
}

private fun isPrivateOrOverlayTarget(address: String): Boolean {
    val lower = address.trim().lowercase()
    if (lower.startsWith("fd7a:115c:a1e0:")) return true
    val parts = lower.split('.')
    if (parts.size == 4) {
        val a = parts[0].toIntOrNull() ?: return false
        val b = parts[1].toIntOrNull() ?: return false
        if (a == 10) return true
        if (a == 192 && b == 168) return true
        if (a == 172 && b in 16..31) return true
        if (a == 100 && b in 64..127) return true
    }
    return false
}

private fun isTailscaleOverlayTarget(address: String): Boolean {
    val lower = address.trim().lowercase()
    if (lower.startsWith("fd7a:115c:a1e0:")) return true
    val parts = lower.split('.')
    if (parts.size == 4) {
        val a = parts[0].toIntOrNull() ?: return false
        val b = parts[1].toIntOrNull() ?: return false
        return a == 100 && b in 64..127
    }
    return false
}

/**
 * Returns true when an authenticated UDP peer address is a genuine local-network / intranet endpoint
 * (RFC1918 private LAN, loopback, or IPv6 link-local on a physical non-overlay socket), excluding
 * Tailscale/CGNAT overlays (`100.64.0.0/10`, `fd7a:115c:a1e0::`), proxy Fake-IP (`198.18.0.0/15`),
 * and global WAN IPv4/IPv6 hole-punched endpoints.
 */
internal fun isPhysicalLanUdpPeer(address: String?, viaOverlaySocket: Boolean = false): Boolean {
    if (viaOverlaySocket || address.isNullOrBlank()) return false
    val trimmed = address.trim().removePrefix("/").substringBefore('%')
    val clean = if (trimmed.lowercase().startsWith("::ffff:")) trimmed.substring(7) else trimmed
    if (clean.contains(':')) {
        val lower = clean.lowercase()
        if (lower == "::1") return true
        return lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")
    }
    val parts = clean.split('.')
    if (parts.size != 4) return false
    val a = parts[0].toIntOrNull() ?: return false
    val b = parts[1].toIntOrNull() ?: return false
    val c = parts[2].toIntOrNull() ?: return false
    val d = parts[3].toIntOrNull() ?: return false
    if (a !in 0..255 || b !in 0..255 || c !in 0..255 || d !in 0..255) return false
    if (a == 127) return true
    if (a == 198 && (b == 18 || b == 19)) return false
    if (a == 100 && b in 64..127) return false
    return (a == 192 && b == 168) || a == 10 || (a == 172 && b in 16..31)
}

internal fun resolveRemoteDesktopPathLabel(
    isUdpTransport: Boolean,
    udpPeerIsLan: Boolean,
    devicePath: String?,
): String = when {
    isUdpTransport && udpPeerIsLan -> "LAN"
    isUdpTransport -> "P2P"
    devicePath == "lan" -> "LAN"
    devicePath == "p2p" -> "P2P"
    else -> "Relay"
}

internal class RemoteDesktopUdpClient(
    private val scope: CoroutineScope,
    private val onUdpActive: () -> Unit,
    private val onMediaFrame: (RemoteDesktopMediaFrame) -> Unit,
    private val onAudioPacket: (RemoteDesktopAudioPacket) -> Unit = {},
    private val onKcpPacket: (ByteArray) -> Unit = {},
    private val onRttMs: (Int) -> Unit = {},
    private val onUdpInactive: () -> Unit = {},
    private val onUdpPeerUpdated: (isLanPeer: Boolean) -> Unit = {},
    private val onSrflxUpdated: (candidates: List<RemoteDesktopUdpCandidate>, natKind: String, portDelta: Int?, generation: Int) -> Unit = { _, _, _, _ -> },
    private val enableStunDiscovery: Boolean = false,
    private val relayUrl: String? = null,
    private val bindPhysicalSocket: ((DatagramSocket) -> Boolean)? = null,
    private val bindPhysicalIpv6Socket: ((DatagramSocket) -> Boolean)? = null,
    private val resolveOnPhysicalNetwork: ((String) -> InetAddress?)? = null,
    private val stallTimeoutMs: Long = REMOTE_DESKTOP_UDP_CLIENT_STALL_MS,
    private val steadyKeepaliveTicks: Int = 2,
    @Volatile var hostAllowsV2: Boolean = true,
    private val isWaitingForKeyframeProvider: () -> Boolean = { false },
    private val allowPrivateBirthdayTargetsForTesting: Boolean = false,
    private val stunTargetsOverrideForTesting: List<Pair<String, Int>>? = null,
    private val birthdayAuxSocketCount: Int = 96,
    private val birthdayScanMaxProbes: Int = 2_496,
    private val birthdayOpenerDelayMs: Long = 20L,
    private val birthdayScanDelayMs: Long = 340L,
    private val trace: (String) -> Unit = {},
) {
    private data class HeldMediaFrame(
        val frame: RemoteDesktopMediaFrame,
        val storedAtMs: Long,
    )

    private val lock = Any()
    private val holdLock = Any()
    private val heldFrames = ArrayList<HeldMediaFrame>(REMOTE_DESKTOP_UDP_MAX_HELD_FRAMES)
    private val closed = AtomicBoolean(false)
    private val signaledActive = AtomicBoolean(false)
    private val reassembler = OrbuFrameReassembler(ORBU_MAX_ACTIVE_FRAMES)
    private val probeSeq = java.util.concurrent.atomic.AtomicInteger(1)
    private val probeSentAtMs = java.util.concurrent.ConcurrentHashMap<Long, Long>()
    private val controlSeq = java.util.concurrent.atomic.AtomicInteger(1)
    private data class QueuedReliableControl(
        val jsonBytes: ByteArray,
        val onAcked: (() -> Unit)?,
        val onFallback: (() -> Unit)?,
    )

    private data class InFlightReliableControl(
        val seq: Long,
        val packetBytes: ByteArray,
        val onAcked: (() -> Unit)?,
        val onFallback: (() -> Unit)?,
        var retryJob: Job? = null,
    )

    private val reliableControlLock = Any()
    private var inFlightReliableControl: InFlightReliableControl? = null
    private val reliableControlQueue = ArrayDeque<QueuedReliableControl>()
    private var reliableControlCooldownUntilMs: Long = 0L
    private val txExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "orbis-rdp-udp-tx").apply {
            isDaemon = true
            priority = Thread.MAX_PRIORITY
        }
    }
    private data class StunSampleEntry(
        val serverKey: String,
        val ip: String,
        val port: Int,
        val sendOrder: Int,
    )

    private val stunSendLock = Any()
    private val stunSendSeq = java.util.concurrent.atomic.AtomicInteger(0)
    private val pendingStunTx = java.util.concurrent.ConcurrentHashMap<String, Pair<String, Int>>()
    private val srflxSamples = java.util.concurrent.CopyOnWriteArrayList<StunSampleEntry>()
    @Volatile private var detectedNatKind: String = "unknown"
    @Volatile private var detectedPortDelta: Int? = null
    @Volatile private var socket: DatagramSocket? = null
    @Volatile private var ipv6Socket: DatagramSocket? = null
    @Volatile private var overlaySocket: DatagramSocket? = null
    @Volatile private var localCandidates: List<RemoteDesktopUdpCandidate> = emptyList()
    @Volatile private var lastLocalIpSignature: String = ""
    @Volatile var candidateGeneration = 0
        private set
    @Volatile private var currentOffer: RemoteDesktopUdpOffer? = null
    private val explicitNomination get() = hostAllowsV2 && currentOffer?.supportsExplicitNomination == true
    @Volatile private var supportsDirectControl: Boolean = false
    @Volatile private var sessionKeyBytes: ByteArray? = null
    @Volatile private var tokenBytes: ByteArray? = null
    @Volatile private var remoteTargets: List<InetSocketAddress> = emptyList()
    @Volatile private var verifiedPeer: SocketAddress? = null
    @Volatile private var verifiedSocket: DatagramSocket? = null
    @Volatile private var peerActivatedAtMs: Long = 0L
    @Volatile private var lastInboundMs: Long = 0L
    @Volatile private var lastMediaInboundMs: Long = 0L
    private val penalizedPeerIps = java.util.concurrent.ConcurrentHashMap<String, Long>()
    @Volatile private var latestRttMs: Int = 35
    private var needsReprobe = true
    private var receiveJob: Job? = null
    private var ipv6ReceiveJob: Job? = null
    private var overlayReceiveJob: Job? = null
    private var probeJob: Job? = null
    private var recoveryJob: Job? = null
    private class BirthdayAuxEntry(
        val socket: java.net.MulticastSocket,
        val pfd: android.os.ParcelFileDescriptor?,
    ) {
        // 0 = PROBING, 1 = NOMINATED, 2 = CLOSED (guarded by birthdayLock)
        var state: Int = 0

        fun closeAll() {
            runCatching { pfd?.close() }
            runCatching { socket.close() }
        }
    }

    private val birthdayLock = Any()
    private var birthdayMode: String = "none"
    private var birthdaySignature: String = ""
    private var exhaustedBirthdaySignature: String = ""
    private var birthdayJob: Job? = null
    private var birthdayPollGeneration: Int = 0
    private var birthdayPollThread: Thread? = null
    private val birthdayAuxEntries = ArrayList<BirthdayAuxEntry>()
    private var retainedBirthdayEntry: BirthdayAuxEntry? = null
    @Volatile private var latestExcludedBirthdayPorts: Set<Int> = emptySet()

    private fun currentReorderHoldMs(): Long =
        (latestRttMs.toLong() * 3L / 2L + 20L).coerceIn(REMOTE_DESKTOP_UDP_NACK_HOLD_MS, 115L)

    private fun currentNackRetryGapMs(): Long =
        latestRttMs.toLong().coerceIn(25L, 100L)

    fun hasActiveKeyframeInProgress(): Boolean =
        reassembler.hasActiveKeyframeInProgress(monoMs())

    fun hasStuckIncompleteFrame(thresholdMs: Long): Boolean =
        reassembler.hasStuckIncompleteFrame(thresholdMs, monoMs())

    private fun sendUdpDatagram(
        sock: DatagramSocket,
        bytes: ByteArray,
        length: Int = bytes.size,
        target: SocketAddress,
    ) {
        val ch = sock.channel
        if (ch != null && !ch.isBlocking) {
            ch.send(ByteBuffer.wrap(bytes, 0, length), target)
        } else {
            sock.send(DatagramPacket(bytes, length, target))
        }
    }

    private fun isEligibleBirthdayTargetIpv4(address: String): Boolean {
        if (address.contains(':')) return false
        if (allowPrivateBirthdayTargetsForTesting && address.startsWith("127.")) {
            return classifyRemoteDesktopUdpIpv4(address, allowLoopback = true) != null
        }
        if (classifyRemoteDesktopUdpIpv4(address, allowLoopback = false) == null) return false
        return !address.startsWith("127.") && !isPrivateOrOverlayTarget(address)
    }

    private fun setBirthdaySocketTtl(
        sock: java.net.MulticastSocket,
        pfd: android.os.ParcelFileDescriptor?,
        ttl: Int,
    ) {
        val clamped = ttl.coerceIn(1, 255)
        runCatching { sock.timeToLive = clamped }
        val fd = runCatching { pfd?.fileDescriptor }.getOrNull()
        if (fd != null) {
            runCatching {
                android.system.Os.setsockoptInt(
                    fd,
                    android.system.OsConstants.IPPROTO_IP,
                    android.system.OsConstants.IP_TTL,
                    clamped,
                )
            }
        }
    }

    private fun applyProbingTtlLocked(entry: BirthdayAuxEntry, ttl: Int): Boolean =
        synchronized(birthdayLock) {
            if (entry.state != 0 || retainedBirthdayEntry === entry || entry.socket.isClosed) {
                false
            } else {
                setBirthdaySocketTtl(entry.socket, entry.pfd, ttl)
                true
            }
        }

    private fun teardownBirthdayState(keepSocket: DatagramSocket? = null) {
        var keepEntry: BirthdayAuxEntry? = null
        val entriesToClose = ArrayList<BirthdayAuxEntry>()

        synchronized(birthdayLock) {
            val effectiveKeepSocket = keepSocket ?: if (!closed.get() && signaledActive.get()) verifiedSocket else null
            birthdayJob?.cancel()
            birthdayJob = null
            birthdayMode = "none"
            birthdaySignature = ""

            if (effectiveKeepSocket != null) {
                val retained = retainedBirthdayEntry
                if (retained != null && retained.socket === effectiveKeepSocket) {
                    keepEntry = retained
                } else {
                    keepEntry = birthdayAuxEntries.firstOrNull { it.socket === effectiveKeepSocket }
                }
            }

            for (entry in birthdayAuxEntries) {
                if (keepEntry != null && entry === keepEntry) continue
                entry.state = 2
                entriesToClose.add(entry)
            }
            birthdayAuxEntries.clear()

            val prevRetained = retainedBirthdayEntry
            if (prevRetained != null && (keepEntry == null || prevRetained !== keepEntry)) {
                prevRetained.state = 2
                entriesToClose.add(prevRetained)
                retainedBirthdayEntry = null
            }
            if (keepEntry != null) {
                keepEntry!!.state = 1
                retainedBirthdayEntry = keepEntry
                // Atomically restore unicast IP_TTL=64 under birthdayLock while keepEntry.pfd is co-lived & open!
                setBirthdaySocketTtl(keepEntry!!.socket, keepEntry!!.pfd, 64)
            } else {
                birthdayPollGeneration += 1
                birthdayPollThread = null
            }
        }

        if (keepEntry != null) {
            runCatching { keepEntry!!.socket.receiveBufferSize = 4 * 1024 * 1024 }
            runCatching { keepEntry!!.socket.sendBufferSize = 1024 * 1024 }
        }
        for (entry in entriesToClose) {
            entry.closeAll()
        }
    }

    private fun startJvmFallbackAuxReader(entry: BirthdayAuxEntry) {
        val s = entry.socket
        Thread(
            {
                val buf = ByteArray(2048)
                val pkt = DatagramPacket(buf, buf.size)
                runCatching { s.soTimeout = 250 }
                while (!closed.get() && !s.isClosed) {
                    try {
                        pkt.length = buf.size
                        s.receive(pkt)
                        if (pkt.length >= 20) {
                            processInboundOrbuDatagram(s, pkt.socketAddress, pkt.data, pkt.length)
                        }
                    } catch (_: java.net.SocketTimeoutException) {
                        continue
                    } catch (_: Exception) {
                        if (closed.get() || s.isClosed) break
                    }
                }
            },
            "orbis-udp-bday-jvm-rx",
        ).apply {
            isDaemon = true
            start()
        }
    }

    private fun startBirthdayPollThread(gen: Int): Thread {
        val thread = Thread(
            {
                val rxBuf = ByteArray(2048)
                val rxPkt = DatagramPacket(rxBuf, rxBuf.size)
                while (!closed.get()) {
                    var modeNow = "stop"
                    var retainedOnly: BirthdayAuxEntry? = null
                    var pollSnapshot: List<BirthdayAuxEntry> = emptyList()
                    synchronized(birthdayLock) {
                        if (birthdayPollGeneration != gen) {
                            modeNow = "stop"
                        } else if (
                            birthdayMode != "opener" &&
                            birthdayAuxEntries.isEmpty() &&
                            retainedBirthdayEntry != null
                        ) {
                            if (retainedBirthdayEntry!!.pfd == null && retainedBirthdayEntry!!.socket.soTimeout >= 200) {
                                // Desktop JVM fallback reader thread is already servicing this retained socket
                                modeNow = "stop"
                            } else {
                                modeNow = "retained"
                                retainedOnly = retainedBirthdayEntry
                            }
                        } else if (birthdayMode != "opener" && birthdayAuxEntries.isEmpty()) {
                            modeNow = "stop"
                        } else {
                            val list = ArrayList<BirthdayAuxEntry>(birthdayAuxEntries.size + 1)
                            for (e in birthdayAuxEntries) {
                                if (e.pfd != null && !e.socket.isClosed) list.add(e)
                            }
                            val ret = retainedBirthdayEntry
                            if (ret != null && ret.pfd != null && !ret.socket.isClosed && !list.contains(ret)) {
                                list.add(ret)
                            }
                            modeNow = "poll"
                            pollSnapshot = list
                        }
                    }
                    if (modeNow == "stop") break
                    if (modeNow == "retained" && retainedOnly != null) {
                        val winner = retainedOnly!!
                        // Keep winner.pfd co-lived with winner.socket until closeAll(): on Android API 26-28,
                        // closing ParcelFileDescriptor.fromDatagramSocket() prematurely closes winSock's own fd!
                        val winSock = winner.socket
                        setBirthdaySocketTtl(winSock, winner.pfd, 64)
                        runCatching { winSock.soTimeout = 250 }
                        while (!closed.get() && !winSock.isClosed) {
                            val stillRetained = synchronized(birthdayLock) {
                                birthdayPollGeneration == gen && retainedBirthdayEntry === winner
                            }
                            if (!stillRetained) break
                            try {
                                rxPkt.length = rxBuf.size
                                winSock.receive(rxPkt)
                                if (rxPkt.length >= 20) {
                                    processInboundOrbuDatagram(winSock, rxPkt.socketAddress, rxPkt.data, rxPkt.length)
                                }
                            } catch (_: java.net.SocketTimeoutException) {
                                continue
                            } catch (_: Exception) {
                                if (closed.get() || winSock.isClosed) break
                            }
                        }
                        continue
                    }
                    if (pollSnapshot.isEmpty()) {
                        try {
                            Thread.sleep(8L)
                        } catch (_: InterruptedException) {
                            break
                        }
                        continue
                    }
                    val pollFds = try {
                        Array(pollSnapshot.size) { idx ->
                            android.system.StructPollfd().apply {
                                fd = pollSnapshot[idx].pfd?.fileDescriptor
                                events = android.system.OsConstants.POLLIN.toShort()
                            }
                        }
                    } catch (_: Throwable) {
                        null
                    }
                    if (pollFds == null) {
                        try {
                            Thread.sleep(10L)
                        } catch (_: InterruptedException) {
                            break
                        }
                        continue
                    }
                    val ready = try {
                        android.system.Os.poll(pollFds, 18)
                    } catch (_: Throwable) {
                        if (closed.get()) break else 0
                    }
                    if (ready <= 0) continue
                    for (idx in pollFds.indices) {
                        val rev = pollFds[idx].revents.toInt()
                        if ((rev and android.system.OsConstants.POLLIN) == 0) continue
                        val entry = pollSnapshot[idx]
                        val s = entry.socket
                        if (s.isClosed || closed.get()) continue
                        var drained = 0
                        while (drained < 8 && !s.isClosed && !closed.get()) {
                            try {
                                rxPkt.length = rxBuf.size
                                s.receive(rxPkt)
                                drained += 1
                                if (rxPkt.length >= 20) {
                                    processInboundOrbuDatagram(s, rxPkt.socketAddress, rxPkt.data, rxPkt.length)
                                }
                            } catch (_: java.net.SocketTimeoutException) {
                                break
                            } catch (_: Exception) {
                                break
                            }
                        }
                    }
                }
            },
            "orbis-udp-bday-rx",
        ).apply {
            isDaemon = true
        }
        thread.start()
        return thread
    }

    private fun encodeProbeDatagram(nowMs: Long, nominate: Boolean = false): ByteArray? {
        val activeKey = sessionKeyBytes ?: return null
        val activeToken = tokenBytes ?: return null
        var seq = probeSeq.getAndIncrement()
        if (seq == 0) seq = probeSeq.getAndIncrement() // Zero is reserved for hole punching.
        val pingPlaintext = ByteArray(activeToken.size + 4)
        activeToken.copyInto(pingPlaintext, 0)
        ByteBuffer.wrap(pingPlaintext, activeToken.size, 4)
            .order(ByteOrder.BIG_ENDIAN)
            .putInt(seq.toInt())
        val pkt = runCatching {
            encodeOrbuControlPacket(ORBU_KIND_PROBE, activeKey, pingPlaintext, nominate = nominate)
        }.getOrNull() ?: return null
        probeSentAtMs[seq.toLong() and 0xffff_ffffL] = nowMs
        if (probeSentAtMs.size > 32) {
            val cutoff = nowMs - 10_000L
            probeSentAtMs.entries.removeIf { it.value < cutoff }
        }
        return pkt
    }

    /**
     * Coordinates Asymmetric Birthday Collision over IPv4 when one peer is `cone` (`EIM`) and the
     * other is `hard_sym` (`APDM` 5G CGNAT):
     * - `hard_sym` opens 96 non-blocking `DatagramChannel`s multiplexed on 1 `Selector` thread (`0`
     *   `Dispatchers.IO` threads blocked!) bound to the physical cellular network, immediately closing
     *   the other 95 channels upon handshake lock.
     * - `cone` scans `1024..65535` (PBA-block spiral + Fisher-Yates shuffle) from its single primary
     *   `socket` at 400 pps (`4` every `10ms`). Dual `hard_sym x hard_sym` never scans or opens channels.
     */
    private fun reconcileBirthdayPunch() {
        val offer = currentOffer
        val primarySock = socket?.takeIf { !it.isClosed }
        if (closed.get() || signaledActive.get() || offer == null || primarySock == null) {
            teardownBirthdayState(keepSocket = if (signaledActive.get()) verifiedSocket else null)
            return
        }
        val localKind = detectedNatKind
        val remoteKind = offer.natKind ?: "unknown"
        val ranked = rankRemoteDesktopUdpCandidates(offer.candidates, allowLoopback = true, maxCount = 16)
        val now = monoMs()
        val localPublicIps = srflxSamples
            .map { it.ip }
            .filter { !it.startsWith("127.") && !isPrivateOrOverlayTarget(it) }
            .toHashSet()
        val remoteHasPrivateIpv4 = ranked.any { it.family == "ipv4" && isPrivateOrOverlayTarget(it.address) }

        val localHasEligiblePublicSrflx = srflxSamples.any { isEligibleBirthdayTargetIpv4(it.ip) }
        val localEligibleForOpener =
            localKind == "hard_sym" || (localKind == "unknown" && localHasEligiblePublicSrflx)
        val remoteHasFixedPortPerIp =
            remoteKind == "cone" || (remoteKind == "easy_sym" && (offer.portDelta ?: 0) == 0)
        if (localEligibleForOpener && remoteHasFixedPortPerIp) {
            val coneCand = ranked.lastOrNull {
                it.family == "ipv4" &&
                    it.port in 1..65_535 &&
                    isEligibleBirthdayTargetIpv4(it.address) &&
                    !(remoteHasPrivateIpv4 && it.address in localPublicIps) &&
                    !isPeerPenalized(it.address, now)
            }
            val coneAddr = coneCand?.let {
                runCatching { InetSocketAddress(InetAddress.getByName(it.address), it.port) }.getOrNull()
            }
            if (coneCand == null || coneAddr == null) {
                teardownBirthdayState(keepSocket = null)
                return
            }
            val sig = birthdayOpenerSignature(coneCand.address, offer.candidates)
            val totalAux = birthdayAuxSocketCount.coerceIn(0, 256)
            if (totalAux == 0) return

            val skipOpener = synchronized(birthdayLock) {
                closed.get() ||
                    signaledActive.get() ||
                    exhaustedBirthdaySignature == sig ||
                    (birthdayMode == "opener" && birthdaySignature == sig && birthdayPollThread?.isAlive == true)
            }
            if (skipOpener) return

            teardownBirthdayState(keepSocket = null)
            if (closed.get() || signaledActive.get()) return
            val useShortTtl = !allowPrivateBirthdayTargetsForTesting && !coneCand.address.startsWith("127.")
            val wave1HoleTtl = mobileBirthdayOpenerTtlForStage("wave1", useShortTtl = useShortTtl)
            val wave2HoleTtl = mobileBirthdayOpenerTtlForStage("wave2", useShortTtl = useShortTtl)
            synchronized(birthdayLock) {
                if (closed.get() || signaledActive.get()) return
                exhaustedBirthdaySignature = ""
                birthdayMode = "opener"
                birthdaySignature = sig
                val gen = ++birthdayPollGeneration
                birthdayPollThread = startBirthdayPollThread(gen)
                birthdayJob = scope.launch(Dispatchers.IO) {
                    val baseOpenerDelay = birthdayOpenerDelayMs.coerceAtLeast(0L)
                    val unknownOpenerFloor = if (birthdayOpenerDelayMs != 20L) maxOf(baseOpenerDelay, 25L) else 220L
                    val effectiveOpenerDelay = if (localKind == "hard_sym") {
                        baseOpenerDelay
                    } else {
                        maxOf(baseOpenerDelay, unknownOpenerFloor)
                    }
                    if (effectiveOpenerDelay > 0L) delay(effectiveOpenerDelay)
                    var opened = 0
                    var actualBoundCount = 0
                    var physBoundCount = 0
                    var pollMuxCount = 0
                    while (isActive && !closed.get() && !signaledActive.get() && opened < totalAux) {
                        val activeNow = synchronized(birthdayLock) {
                            birthdayMode == "opener" && birthdaySignature == sig && birthdayPollGeneration == gen
                        }
                        if (!activeNow) return@launch
                        val batch = minOf(4, totalAux - opened)
                        opened += batch
                        for (i in 0 until batch) {
                            val auxSock = try {
                                java.net.MulticastSocket(0).apply {
                                    soTimeout = 2
                                    runCatching { receiveBufferSize = 64 * 1024 }
                                    runCatching { sendBufferSize = 64 * 1024 }
                                }
                            } catch (_: Throwable) {
                                null
                            } ?: continue
                            val boundPhys = runCatching { bindPhysicalSocket?.invoke(auxSock) == true }.getOrDefault(false)
                            if (boundPhys) physBoundCount += 1
                            val pfd = runCatching {
                                android.os.ParcelFileDescriptor.fromDatagramSocket(auxSock)
                            }.getOrNull()
                            val hasPollFd = runCatching { pfd?.fileDescriptor != null }.getOrDefault(false)
                            if (!hasPollFd) {
                                runCatching { pfd?.close() }
                            } else {
                                pollMuxCount += 1
                            }
                            val entry = BirthdayAuxEntry(auxSock, if (hasPollFd) pfd else null)
                            setBirthdaySocketTtl(auxSock, entry.pfd, wave1HoleTtl)
                            val accepted = synchronized(birthdayLock) {
                                if (
                                    closed.get() ||
                                    signaledActive.get() ||
                                    birthdayMode != "opener" ||
                                    birthdaySignature != sig ||
                                    birthdayPollGeneration != gen
                                ) {
                                    false
                                } else {
                                    birthdayAuxEntries.add(entry)
                                    true
                                }
                            }
                            if (!accepted) {
                                entry.closeAll()
                                return@launch
                            }
                            actualBoundCount += 1
                            if (!hasPollFd) {
                                startJvmFallbackAuxReader(entry)
                            }
                            val probeBytes = encodeProbeDatagram(monoMs())
                            if (probeBytes != null) {
                                runCatching {
                                    auxSock.send(DatagramPacket(probeBytes, probeBytes.size, coneAddr))
                                }
                            }
                        }
                        if (opened < totalAux) delay(5L)
                    }
                    trace(
                        "p2p.bday.opener target=${coneCand.address}:${coneCand.port} opened=$actualBoundCount phys=$physBoundCount poll=$pollMuxCount ttl=$wave1HoleTtl->$wave2HoleTtl",
                    )
                    // Wave 2 (+180ms): heal any 5G NR HARQ air-interface packet loss right before Host scanner starts!
                    delay(180L)
                    val wave2Snapshot = synchronized(birthdayLock) {
                        if (
                            closed.get() ||
                            signaledActive.get() ||
                            birthdayMode != "opener" ||
                            birthdaySignature != sig ||
                            birthdayPollGeneration != gen
                        ) {
                            emptyList()
                        } else {
                            birthdayAuxEntries.toList()
                        }
                    }
                    if (wave2Snapshot.isEmpty()) return@launch
                    for ((idx, entry) in wave2Snapshot.withIndex()) {
                        if (!isActive || closed.get() || signaledActive.get()) return@launch
                        if (!applyProbingTtlLocked(entry, wave2HoleTtl)) continue
                        val probeBytes = encodeProbeDatagram(monoMs()) ?: return@launch
                        runCatching {
                            entry.socket.send(DatagramPacket(probeBytes, probeBytes.size, coneAddr))
                        }
                        if ((idx + 1) % 8 == 0) delay(4L)
                    }
                    for (passIdx in 1..5) {
                        delay(1_600L)
                        val snapshot = synchronized(birthdayLock) {
                            if (
                                closed.get() ||
                                signaledActive.get() ||
                                birthdayMode != "opener" ||
                                birthdaySignature != sig ||
                                birthdayPollGeneration != gen
                            ) {
                                emptyList()
                            } else {
                                birthdayAuxEntries.toList()
                            }
                        }
                        if (snapshot.isEmpty()) return@launch
                        val passTtl = mobileBirthdayOpenerTtlForStage("refresh", refreshPass = passIdx, useShortTtl = useShortTtl)
                        for ((idx, entry) in snapshot.withIndex()) {
                            if (!isActive || closed.get() || signaledActive.get()) return@launch
                            if (!applyProbingTtlLocked(entry, passTtl)) continue
                            val probeBytes = encodeProbeDatagram(monoMs()) ?: return@launch
                            runCatching {
                                entry.socket.send(DatagramPacket(probeBytes, probeBytes.size, coneAddr))
                            }
                            if ((idx + 1) % 8 == 0) delay(8L)
                        }
                    }
                    // Bounded opener lifetime: auto-reap 96 un-nominated sockets & Os.poll thread 2.5s after Refresh #5.
                    delay(2_500L)
                    val shouldRetire = synchronized(birthdayLock) {
                        if (
                            !closed.get() &&
                            !signaledActive.get() &&
                            birthdayMode == "opener" &&
                            birthdaySignature == sig &&
                            birthdayPollGeneration == gen
                        ) {
                            exhaustedBirthdaySignature = sig
                            true
                        } else {
                            false
                        }
                    }
                    if (shouldRetire) {
                        teardownBirthdayState(keepSocket = null)
                    }
                }
            }
            return
        }

        val localCanScanFixedPort =
            localKind == "cone" || (localKind == "easy_sym" && (detectedPortDelta ?: 0) == 0)
        val remoteEligibleForScan = remoteKind == "hard_sym" || remoteKind == "unknown"
        if (localCanScanFixedPort && remoteEligibleForScan) {
            val targets = ArrayList<Pair<InetAddress, ArrayList<Int>>>(2)
            val targetIpStrings = ArrayList<String>(2)
            val targetByIp = HashMap<String, ArrayList<Int>>()
            for (cand in ranked.asReversed()) {
                if (cand.family != "ipv4" || cand.port !in 1..65_535) continue
                if (!isEligibleBirthdayTargetIpv4(cand.address)) continue
                if (remoteHasPrivateIpv4 && cand.address in localPublicIps) continue
                if (isPeerPenalized(cand.address, now)) continue
                var ports = targetByIp[cand.address]
                if (ports == null) {
                    if (targets.size >= 2) continue
                    val inet = runCatching { InetAddress.getByName(cand.address) }.getOrNull() ?: continue
                    ports = ArrayList(6)
                    targetByIp[cand.address] = ports
                    targets.add(inet to ports)
                    targetIpStrings.add(cand.address)
                }
                if (cand.port !in ports && ports.size < 6) {
                    ports.add(cand.port)
                }
            }
            if (targets.isEmpty()) {
                teardownBirthdayState(keepSocket = null)
                return
            }
            val sig = "scanner|${targetIpStrings.joinToString(",")}"
            val skipScanner = synchronized(birthdayLock) {
                closed.get() ||
                    signaledActive.get() ||
                    (birthdayMode == "scanner" && birthdaySignature == sig && birthdayJob?.isActive == true)
            }
            if (skipScanner) return

            teardownBirthdayState(keepSocket = null)
            if (closed.get() || signaledActive.get()) return
            val totalBudget = birthdayScanMaxProbes.coerceAtLeast(0)
            if (totalBudget == 0) return
            val perTargetLimit = maxOf(1, (totalBudget + targets.size - 1) / targets.size)
            val schedules = targets.mapNotNull { (inet, basePorts) ->
                val pts = buildMobileBirthdayScanPorts(
                    basePorts = basePorts,
                    excludedPorts = latestExcludedBirthdayPorts,
                    maxProbes = perTargetLimit,
                )
                if (pts.isEmpty()) null else (inet to pts)
            }
            if (schedules.isEmpty()) return

            synchronized(birthdayLock) {
                if (closed.get() || signaledActive.get()) return
                birthdayMode = "scanner"
                birthdaySignature = sig
                birthdayJob = scope.launch(Dispatchers.IO) {
                    val baseScanDelay = birthdayScanDelayMs.coerceAtLeast(0L)
                    val unknownScanFloor = if (birthdayScanDelayMs != 340L) maxOf(baseScanDelay, 40L) else 460L
                    val effectiveScanDelay = if (remoteKind == "hard_sym") {
                        baseScanDelay
                    } else {
                        maxOf(baseScanDelay, unknownScanFloor)
                    }
                    if (effectiveScanDelay > 0L) delay(effectiveScanDelay)
                    val cursors = IntArray(schedules.size)
                    var totalSent = 0
                    var rrIdx = 0
                    while (isActive && !closed.get() && !signaledActive.get() && totalSent < totalBudget) {
                        val activeNow = synchronized(birthdayLock) {
                            birthdayMode == "scanner" && birthdaySignature == sig
                        }
                        if (!activeNow) return@launch
                        val scanSock = socket?.takeIf { !it.isClosed } ?: return@launch
                        val probeBytes = encodeProbeDatagram(monoMs()) ?: return@launch
                        var sentInBatch = 0
                        while (sentInBatch < 4 && totalSent < totalBudget) {
                            var progressed = false
                            for (tries in schedules.indices) {
                                val idx = rrIdx % schedules.size
                                rrIdx += 1
                                val (inet, pts) = schedules[idx]
                                if (cursors[idx] < pts.size) {
                                    val port = pts[cursors[idx]]
                                    cursors[idx] += 1
                                    totalSent += 1
                                    sentInBatch += 1
                                    runCatching {
                                        sendUdpDatagram(
                                            scanSock,
                                            probeBytes,
                                            probeBytes.size,
                                            InetSocketAddress(inet, port),
                                        )
                                    }
                                    progressed = true
                                    break
                                }
                            }
                            if (!progressed) break
                        }
                        val hasMore = totalSent < totalBudget && schedules.indices.any { cursors[it] < schedules[it].second.size }
                        if (!hasMore) break
                        delay(10L)
                    }
                }
            }
            return
        }

        teardownBirthdayState(keepSocket = null)
    }

    private fun monoMs(): Long = System.nanoTime() / 1_000_000L

    private fun ipSignature(cands: List<RemoteDesktopUdpCandidate>): String =
        cands.map { "${it.family}:${it.address}" }.sorted().joinToString(",")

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
                    runCatching { receiveBufferSize = 4 * 1024 * 1024 }
                    runCatching { sendBufferSize = 1024 * 1024 }
                }
            }.getOrNull() ?: return emptyList()
            val boundPhysical = bindPhysicalSocket?.invoke(created) == true
            val createdIpv6 = runCatching {
                val candSock6 = DatagramSocket(0).apply {
                    reuseAddress = true
                    runCatching { receiveBufferSize = 2 * 1024 * 1024 }
                    runCatching { sendBufferSize = 1024 * 1024 }
                }
                if (bindPhysicalIpv6Socket?.invoke(candSock6) == true) {
                    candSock6
                } else {
                    runCatching { candSock6.close() }
                    null
                }
            }.getOrNull()
            val createdOverlay = if (boundPhysical) {
                runCatching {
                    DatagramSocket(0).apply {
                        reuseAddress = true
                        runCatching { receiveBufferSize = 2 * 1024 * 1024 }
                        runCatching { sendBufferSize = 1024 * 1024 }
                    }
                }.getOrNull()
            } else {
                null
            }
            candidateGeneration++
            socket = created
            ipv6Socket = createdIpv6
            overlaySocket = createdOverlay
            pendingStunTx.clear()
            srflxSamples.clear()
            stunSendSeq.set(0)
            detectedNatKind = "unknown"
            detectedPortDelta = null
            val discovered = discoverLocalUdpCandidates(
                port = created.localPort,
                overlayPort = createdOverlay?.localPort ?: 0,
                ipv6Port = createdIpv6?.localPort ?: 0,
            )
            localCandidates = discovered
            lastLocalIpSignature = ipSignature(discovered)
            startReceiveLoopLocked(created, kind = 0)
            if (createdIpv6 != null) {
                startReceiveLoopLocked(createdIpv6, kind = 2)
            }
            if (createdOverlay != null) {
                startReceiveLoopLocked(createdOverlay, kind = 1)
            }
            if (enableStunDiscovery) {
                launchStunProbeAsync(created)
            }
            return localCandidates
        }
    }

    suspend fun awaitInitialCandidates(maxWaitMs: Long = 140L): Triple<List<RemoteDesktopUdpCandidate>, String, Int?> {
        ensureBound()
        if (enableStunDiscovery && maxWaitMs > 0L) {
            var waited = 0L
            while (waited < maxWaitMs && !closed.get() && srflxSamples.size < 2) {
                delay(20L)
                waited += 20L
            }
        }
        return Triple(mergedCandidatesWithSrflx(), detectedNatKind, detectedPortDelta)
    }

    private fun socketsForProbingTarget(target: SocketAddress, fallback: DatagramSocket): List<DatagramSocket> {
        val phys = socket?.takeIf { !it.isClosed } ?: fallback
        val inetTarget = target as? InetSocketAddress
        val hostAddr = inetTarget?.address?.hostAddress
        val ov = overlaySocket?.takeIf { !it.isClosed }
        val dedicatedV6 = ipv6Socket?.takeIf { !it.isClosed }
        if (inetTarget?.address is Inet6Address && hostAddr != null) {
            val lower6 = hostAddr.substringBefore('%').lowercase()
            if (inetTarget.address.isLoopbackAddress || isTailscaleOverlayTarget(lower6)) {
                return if (ov != null) listOf(ov) else listOf(phys)
            }
            if (lower6.startsWith("fc") || lower6.startsWith("fd")) {
                val out = ArrayList<DatagramSocket>(3)
                if (dedicatedV6 != null) out.add(dedicatedV6)
                if (!out.any { it === phys }) out.add(phys)
                if (ov != null && !out.any { it === ov }) out.add(ov)
                return out
            }
            return if (dedicatedV6 != null && dedicatedV6 !== phys) listOf(dedicatedV6, phys) else listOf(phys)
        }
        if (ov == null || hostAddr == null) return listOf(phys)
        if (inetTarget?.address?.isLoopbackAddress == true) {
            return listOf(ov)
        }
        // Happy-Eyeballs dual-path probe for RFC1918 private AND ambiguous RFC 6598 (`100.64.0.0/10`) addresses:
        // covers physical Wi-Fi / Campus IPoE (`100.64/10`) AND routed VPN tunnels (Tailscale, WireGuard, ZeroTier, Corporate VPN)!
        if (isPrivateOrOverlayTarget(hostAddr)) {
            return listOf(phys, ov)
        }
        // Public WAN `srflx` always probes via physical non-VPN socket so Fake-IP TUN never hijacks hole-punching
        return listOf(phys)
    }

    private fun sendStunBindingProbe(sock: DatagramSocket, serverKey: String, target: InetSocketAddress) {
        val (reqBytes, txHex) = encodeStunBindingRequestDatagram()
        synchronized(stunSendLock) {
            val order = stunSendSeq.incrementAndGet()
            pendingStunTx[txHex] = (serverKey to order)
            runCatching {
                sock.send(DatagramPacket(reqBytes, reqBytes.size, target))
            }.onFailure {
                pendingStunTx.remove(txHex)
            }
        }
    }

    private fun launchStunProbeAsync(sock: DatagramSocket) {
        val overrideTargets = stunTargetsOverrideForTesting
        if (!overrideTargets.isNullOrEmpty()) {
            for (entry in overrideTargets) {
                val (host, port) = entry
                scope.launch(Dispatchers.IO) {
                    if (closed.get() || sock.isClosed) return@launch
                    val addr = runCatching { InetAddress.getByName(host) }.getOrNull() ?: return@launch
                    if (closed.get() || sock.isClosed) return@launch
                    sendStunBindingProbe(sock, "t0|$host:$port", InetSocketAddress(addr, port))
                }
            }
            return
        }
        val relayHosts = relayMobileStunHosts(relayUrl)
        // When connected to a self-hosted private / Campus-L3 / Tailscale IPv4 Relay, probe the Relay's
        // co-hosted non-3478 IPv4 STUN first so internal VLAN / NAT / SLIRP reflexive tuples are not
        // shadowed by outer ISP public STUN replies (<160ms), falling back to public STUN if unhosted.
        val preferRelayFirst = relayHosts.any { !it.first.contains(':') && isPrivateOrOverlayTarget(it.first) }
        val tier0Hosts = if (preferRelayFirst) relayHosts else CHINA_MAINLAND_STUN_HOSTS
        val tier1Hosts = if (preferRelayFirst) CHINA_MAINLAND_STUN_HOSTS else relayHosts
        for (entry in tier0Hosts) {
            val (host, port) = entry
            scope.launch(Dispatchers.IO) {
                if (closed.get() || sock.isClosed) return@launch
                val addr = resolveNonFakeStunAddress(host, resolveOnPhysicalNetwork) ?: return@launch
                if (closed.get() || sock.isClosed) return@launch
                sendStunBindingProbe(sock, "t0|$host:$port", InetSocketAddress(addr, port))
            }
        }
        scope.launch(Dispatchers.IO) {
            delay(95L)
            if (closed.get() || sock.isClosed) return@launch
            if (srflxSamples.count { it.serverKey.startsWith("t0|") } < 2) {
                for (entry in tier0Hosts) {
                    val (host, port) = entry
                    launch(Dispatchers.IO) {
                        if (closed.get() || sock.isClosed) return@launch
                        val addr = resolveNonFakeStunAddress(host, resolveOnPhysicalNetwork) ?: return@launch
                        if (closed.get() || sock.isClosed) return@launch
                        sendStunBindingProbe(sock, "t0|$host:$port", InetSocketAddress(addr, port))
                    }
                }
            }
        }
        if (tier1Hosts.isEmpty()) return
        scope.launch(Dispatchers.IO) {
            delay(160L)
            if (closed.get() || sock.isClosed) return@launch
            if (srflxSamples.count { it.serverKey.startsWith("t0|") } < 2 || detectedNatKind == "hard_sym") {
                for (entry in tier1Hosts) {
                    val (host, port) = entry
                    launch(Dispatchers.IO) {
                        if (closed.get() || sock.isClosed) return@launch
                        val addr = resolveNonFakeStunAddress(host, resolveOnPhysicalNetwork) ?: return@launch
                        if (closed.get() || sock.isClosed) return@launch
                        sendStunBindingProbe(sock, "t1|$host:$port", InetSocketAddress(addr, port))
                    }
                }
            }
        }
    }

    private fun effectiveSrflxSamples(): List<StunSampleEntry> {
        val ordered = srflxSamples.sortedBy { it.sendOrder }
        val tier0 = ordered.filter { it.serverKey.startsWith("t0|") }
        if (tier0.isNotEmpty()) {
            val provenWanIps = tier0.mapTo(HashSet()) { it.ip }
            return ordered.filter { it.serverKey.startsWith("t0|") || it.ip in provenWanIps }
        }
        return ordered
    }

    private fun mergedCandidatesWithSrflx(): List<RemoteDesktopUdpCandidate> {
        val seen = HashSet<String>()
        val merged = ArrayList<RemoteDesktopUdpCandidate>(16)
        for (c in localCandidates) {
            if (seen.add("${c.family}|${c.address}|${c.port}")) merged.add(c)
        }
        val orderedSrflx = effectiveSrflxSamples()
        for (sample in orderedSrflx) {
            if (merged.size >= 16) break
            if (seen.add("ipv4|${sample.ip}|${sample.port}")) {
                merged.add(RemoteDesktopUdpCandidate(address = sample.ip, port = sample.port, family = "ipv4"))
            }
        }
        return merged
    }

    /**
     * Checks whether the phone's active network interfaces changed (e.g., 5G -> Home Wi-Fi or SSID switch).
     * When changed, rebinds a fresh UDP socket on the new OS route and restarts fast hole-punch probing (ICE Restart),
     * returning the new `RemoteDesktopUdpCandidate` list to advertise to Host via `host.desktop.configure`.
     */
    fun checkNetworkChangeAndReprobe(): List<RemoteDesktopUdpCandidate>? {
        if (closed.get()) return null
        val currentPort = socket?.takeIf { !it.isClosed }?.localPort ?: 0
        val currentIpv6Port = ipv6Socket?.takeIf { !it.isClosed }?.localPort ?: 0
        val currentOverlayPort = overlaySocket?.takeIf { !it.isClosed }?.localPort ?: 0
        val probePort = if (currentPort in 1..65_535) currentPort else 9999
        val freshSample = discoverLocalUdpCandidates(probePort, overlayPort = currentOverlayPort, ipv6Port = currentIpv6Port)
        val freshSig = ipSignature(freshSample)
        if (freshSig == lastLocalIpSignature) return null

        var notifyInactive = false
        val reboundResult = synchronized(lock) {
            if (closed.get() || freshSig == lastLocalIpSignature) return null
            penalizedPeerIps.clear()
            synchronized(birthdayLock) { exhaustedBirthdaySignature = "" }
            teardownBirthdayState(keepSocket = null)
            runCatching { socket?.close() }
            runCatching { ipv6Socket?.close() }
            runCatching { overlaySocket?.close() }
            socket = null
            ipv6Socket = null
            overlaySocket = null
            verifiedPeer = null
            verifiedSocket = null
            peerActivatedAtMs = 0L
            if (signaledActive.compareAndSet(true, false)) {
                notifyInactive = true
            }
            val rebound = ensureBound()
            lastLocalIpSignature = ipSignature(rebound)
            val offer = currentOffer
            if (offer != null) {
                needsReprobe = true
                applyOffer(offer)
            }
            rebound
        }
        failAllReliableControlsToFallback(applyCooldown = false)
        if (notifyInactive) {
            onUdpInactive()
        }
        return reboundResult
    }

    fun wakeOnForeground(): List<RemoteDesktopUdpCandidate>? {
        if (closed.get()) return null
        val changedCandidates = checkNetworkChangeAndReprobe()
        if (!changedCandidates.isNullOrEmpty()) {
            return changedCandidates
        }
        penalizedPeerIps.clear()
        val peer = verifiedPeer
        if (signaledActive.get() && peer != null) {
            runCatching {
                txExecutor.execute {
                    if (closed.get()) return@execute
                    val fallbackSock = socket?.takeIf { !it.isClosed } ?: return@execute
                    val activeSock = verifiedSocket?.takeIf { !it.isClosed }
                        ?: socketsForProbingTarget(peer, fallbackSock).firstOrNull()
                        ?: fallbackSock
                    sendImmediateProbeTo(activeSock, peer)
                }
            }
        } else {
            synchronized(birthdayLock) { exhaustedBirthdaySignature = "" }
            val offer = synchronized(lock) { currentOffer }
            if (offer != null && probeJob?.isActive != true) {
                synchronized(lock) {
                    needsReprobe = true
                }
                applyOffer(offer)
            } else if (offer != null) {
                reconcileBirthdayPunch()
            }
        }
        return null
    }

    fun applyOffer(incoming: RemoteDesktopUdpOffer) {
        if (closed.get()) return
        val key = runCatching {
            Crypto.fromBase64UrlFixed(incoming.sessionKey, Crypto.SYMMETRIC_KEY_BYTES, "udpOffer.sessionKey")
        }.getOrNull() ?: return
        val tok = incoming.token.toByteArray(Charsets.UTF_8)

        ensureBound()
        var resyncSrflx: Triple<List<RemoteDesktopUdpCandidate>, String, Int?>? = null
        var notifyInactive = false
        var failReliableControls = false
        synchronized(lock) {
            if (closed.get()) return
            val offer = reconcileUdpOffer(currentOffer, incoming) ?: return
            if (offer == currentOffer && !needsReprobe && (signaledActive.get() || probeJob?.isActive == true)) return
            val sameSession = currentOffer?.sessionKey == offer.sessionKey && currentOffer?.token == offer.token
            val preserveActivePeer = sameSession && signaledActive.get() && verifiedPeer != null
            // Reconciliation already discarded stale generations. Probe replacements and later STUN
            // additions without withdrawing the selected tuple or nominating the entire candidate set.
            val advanced = (offer.candidateGeneration ?: 0) > (currentOffer?.candidateGeneration ?: 0)
            val checkCandidates = preserveActivePeer && offer.candidateGeneration != null &&
                (advanced || offer.candidates != currentOffer?.candidates)
            if (sameSession && advanced) {
                synchronized(birthdayLock) { exhaustedBirthdaySignature = "" }
                teardownBirthdayState(keepSocket = verifiedSocket)
            }
            currentOffer = offer
            supportsDirectControl = offer.supportsDirectControl
            needsReprobe = false
            sessionKeyBytes = key
            tokenBytes = tok
            if (!preserveActivePeer) {
                val wasActive = signaledActive.getAndSet(false)
                verifiedPeer = null
                verifiedSocket = null
                peerActivatedAtMs = 0L
                failReliableControls = true
                if (!sameSession || wasActive) {
                    synchronized(birthdayLock) { exhaustedBirthdaySignature = "" }
                    teardownBirthdayState(keepSocket = null)
                }
                if (wasActive) {
                    notifyInactive = true
                }
                flushAllHeldFrames()
                reassembler.clear()
                lastMediaInboundMs = 0L
            }
            if (srflxSamples.isNotEmpty() && !sameSession) {
                resyncSrflx = Triple(mergedCandidatesWithSrflx(), detectedNatKind, detectedPortDelta)
            }
            probeJob?.cancel()
            recoveryJob?.cancel()
            val currentSock = socket ?: return
            recoveryJob = scope.launch(Dispatchers.IO) {
                while (isActive && !closed.get() && !currentSock.isClosed) {
                    delay(25L)
                    val now = monoMs()
                    flushExpiredHeldFrames(now)
                    val peer = verifiedPeer
                    val key = sessionKeyBytes
                    if (peer != null && key != null && signaledActive.get()) {
                        val activeSock = verifiedSocket?.takeIf { !it.isClosed } ?: currentSock
                        sendNackIfNeeded(activeSock, peer, key, now)
                    }
                }
            }
            val filteredCandidates = rankRemoteDesktopUdpCandidates(offer.candidates, allowLoopback = true, maxCount = 16)
            probeJob = scope.launch(Dispatchers.IO) {
                val localIsSequentialEasySym =
                    detectedNatKind == "easy_sym" && (detectedPortDelta ?: 0) != 0
                val remoteIsSequentialEasySym =
                    offer.natKind == "easy_sym" &&
                        offer.portDelta != null &&
                        offer.portDelta != 0 &&
                        kotlin.math.abs(offer.portDelta) <= 64
                val latestPublicPortByIp = HashMap<String, Int>()
                if (localIsSequentialEasySym) {
                    for (cand in filteredCandidates) {
                        if (cand.family == "ipv4" && !cand.address.startsWith("127.") && !isPrivateOrOverlayTarget(cand.address)) {
                            latestPublicPortByIp[cand.address] = cand.port
                        }
                    }
                }
                val localPublicIps = srflxSamples
                    .map { it.ip }
                    .filter { !it.startsWith("127.") && !isPrivateOrOverlayTarget(it) }
                    .toHashSet()
                val sameWanHairpinRisk = filteredCandidates.any {
                    it.family == "ipv4" && !isPrivateOrOverlayTarget(it.address) && it.address in localPublicIps
                }
                val dualSequentialEasySym =
                    localIsSequentialEasySym && remoteIsSequentialEasySym && !sameWanHairpinRisk
                val localSubnet24Prefixes = localCandidates
                    .filter { it.family == "ipv4" && isPrivateOrOverlayTarget(it.address) }
                    .mapNotNull { cand ->
                        val p = cand.address.split('.')
                        if (p.size == 4) "${p[0]}.${p[1]}.${p[2]}." else null
                    }
                    .toHashSet()
                val initialPrimaryTargets = ArrayList<InetSocketAddress>()
                val deferredSpentStunTargets = ArrayList<InetSocketAddress>()
                val resolved = filteredCandidates.mapNotNull { cand ->
                    val latestPort = latestPublicPortByIp[cand.address]
                    if (latestPort != null && cand.port != latestPort) return@mapNotNull null
                    val isa = runCatching {
                        InetSocketAddress(InetAddress.getByName(cand.address), cand.port)
                    }.getOrNull() ?: return@mapNotNull null
                    val sameSubnet24 = cand.address.startsWith("127.") ||
                        localSubnet24Prefixes.any { cand.address.startsWith(it) }
                    if (dualSequentialEasySym && cand.family == "ipv4" && !sameSubnet24) {
                        deferredSpentStunTargets.add(isa)
                    } else {
                        initialPrimaryTargets.add(isa)
                    }
                    isa
                }
                val intranetHairpinBypass = if (sameWanHairpinRisk) {
                    filteredCandidates.lastOrNull {
                        it.family == "ipv4" && !it.address.startsWith("127.") && isPrivateOrOverlayTarget(it.address)
                    }
                } else {
                    null
                }
                // Campus-safe bounded linear prediction (<= 16 ports) when Host reports sequential EasySymmetric NAT4,
                // plus bounded 8-offset adjacent prediction on public WAN `srflx` (or same-WAN campus intranet bypass).
                val predictedTargets = buildList {
                    val publicBase = intranetHairpinBypass ?: filteredCandidates.lastOrNull {
                        it.family == "ipv4" && !isPrivateOrOverlayTarget(it.address)
                    }
                    val fallbackBase = filteredCandidates.lastOrNull { it.family == "ipv4" }
                    val delta = offer.portDelta
                    if (
                        offer.natKind == "easy_sym" &&
                        delta != null &&
                        delta != 0 &&
                        kotlin.math.abs(delta) <= 64
                    ) {
                        val baseCand = publicBase ?: fallbackBase
                        val baseAddr = baseCand?.let { runCatching { InetAddress.getByName(it.address) }.getOrNull() }
                        if (baseCand != null && baseAddr != null) {
                            val seenPorts = resolved
                                .filter { it.address == baseAddr }
                                .mapTo(HashSet()) { it.port }
                            for (k in 1..16) {
                                val p = baseCand.port + delta * k
                                if (p in 1024..65_535 && seenPorts.add(p)) {
                                    add(InetSocketAddress(baseAddr, p))
                                }
                            }
                        }
                    } else if (
                        detectedNatKind != "hard_sym" &&
                        publicBase != null &&
                        (intranetHairpinBypass != null ||
                            offer.natKind == null ||
                            offer.natKind == "unknown" ||
                            offer.natKind == "hard_sym" ||
                            (offer.natKind == "easy_sym" && (delta ?: 0) == 0))
                    ) {
                        val baseAddr = runCatching { InetAddress.getByName(publicBase.address) }.getOrNull()
                        if (baseAddr != null) {
                            val seenPorts = resolved
                                .filter { it.address == baseAddr }
                                .mapTo(HashSet()) { it.port }
                            for (off in intArrayOf(1, 2, 3, 4, 5, 6, -1, -2)) {
                                val p = publicBase.port + off
                                if (p in 1024..65_535 && seenPorts.add(p)) {
                                    add(InetSocketAddress(baseAddr, p))
                                }
                            }
                        }
                    }
                }
                remoteTargets = resolved
                val excl = HashSet<Int>(resolved.size + predictedTargets.size)
                for (r in resolved) {
                    if (r.address is Inet4Address) excl.add(r.port)
                }
                for (p in predictedTargets) excl.add(p.port)
                latestExcludedBirthdayPorts = excl
                reconcileBirthdayPunch()
                if (resolved.isEmpty() && !signaledActive.get()) return@launch
                var tick = 0
                var burstRemaining = 8
                while (isActive && !closed.get() && !currentSock.isClosed) {
                    val now = monoMs()
                    flushExpiredHeldFrames(now)

                    // Fast client stall watchdog (all packets lost) + asymmetric media-blackhole watchdog
                    // (60B PONGs keep arriving, yet 1200B video chunks are blackholed while awaiting a keyframe,
                    // including initial activation where `lastMediaInboundMs == 0L` and 0 media packets ever arrive!).
                    val totalSilenceStall = lastInboundMs > 0L && now - lastInboundMs >= stallTimeoutMs
                    val mediaRefMs = if (lastMediaInboundMs > 0L) lastMediaInboundMs else peerActivatedAtMs
                    val mediaBlackholeStall =
                        isWaitingForKeyframeProvider() &&
                            mediaRefMs > 0L &&
                            (now - mediaRefMs) >= maxOf(stallTimeoutMs, REMOTE_DESKTOP_UDP_MEDIA_BLACKHOLE_MS)
                    if (signaledActive.get() && (totalSilenceStall || mediaBlackholeStall)) {
                        if (mediaBlackholeStall && !totalSilenceStall) {
                            (verifiedPeer as? InetSocketAddress)?.address?.hostAddress?.lowercase()?.let { ip ->
                                penalizedPeerIps[ip] = now + 15_000L
                            }
                        }
                        verifiedPeer = null
                        verifiedSocket = null
                        synchronized(birthdayLock) { exhaustedBirthdaySignature = "" }
                        teardownBirthdayState(keepSocket = null)
                        peerActivatedAtMs = 0L
                        lastMediaInboundMs = 0L
                        val becameInactive = signaledActive.compareAndSet(true, false)
                        failAllReliableControlsToFallback(applyCooldown = false)
                        if (becameInactive) {
                            onUdpInactive()
                        }
                        reconcileBirthdayPunch()
                        burstRemaining = 8
                    }

                    val isCurrentlyActive = signaledActive.get()
                    val keepaliveMod = steadyKeepaliveTicks.coerceAtLeast(1)
                    val shouldSendProbe = when {
                        !isCurrentlyActive && burstRemaining > 0 -> {
                            burstRemaining -= 1
                            true
                        }
                        // A transparent WAN rebind needs a fresh numbered nomination, not an unsequenced stream.
                        isCurrentlyActive -> (tick % keepaliveMod) == 0 || (explicitNomination && now - lastInboundMs >= 250L)
                        else -> (tick % 36) == 0 || (tick % 36) == 1 // ~8s background Relay->P2P upgrade re-probe
                    }

                    if (shouldSendProbe) {
                        val peer = verifiedPeer
                        if (peer != null && isCurrentlyActive && !(checkCandidates && tick == 0)) {
                            val activeSock = verifiedSocket?.takeIf { !it.isClosed } ?: currentSock
                            sendImmediateProbeTo(activeSock, peer)
                        } else {
                            val probeBytes = encodeProbeDatagram(now) ?: break
                            val includePredictedNow = burstRemaining >= 6 && predictedTargets.isNotEmpty()
                            val orderedCandidatePool = if (includePredictedNow && dualSequentialEasySym) {
                                initialPrimaryTargets
                            } else {
                                resolved
                            }
                            val filterUnpenalized = { pool: List<InetSocketAddress> ->
                                val unpenalized = pool.filter { tgt ->
                                    val ip = tgt.address?.hostAddress?.lowercase() ?: return@filter true
                                    val exp = penalizedPeerIps[ip]
                                    if (exp != null && now >= exp) {
                                        penalizedPeerIps.remove(ip)
                                        true
                                    } else {
                                        exp == null
                                    }
                                }
                                unpenalized.ifEmpty { pool }
                            }
                            for (target in filterUnpenalized(orderedCandidatePool)) {
                                for (targetSock in socketsForProbingTarget(target, currentSock)) {
                                    runCatching {
                                        sendUdpDatagram(targetSock, probeBytes, probeBytes.size, target)
                                    }
                                }
                            }
                            if (includePredictedNow) {
                                for (pred in predictedTargets) {
                                    for (predSock in socketsForProbingTarget(pred, currentSock)) {
                                        runCatching {
                                            sendUdpDatagram(predSock, probeBytes, probeBytes.size, pred)
                                        }
                                    }
                                }
                                if (dualSequentialEasySym && deferredSpentStunTargets.isNotEmpty()) {
                                    for (deferred in filterUnpenalized(deferredSpentStunTargets)) {
                                        for (defSock in socketsForProbingTarget(deferred, currentSock)) {
                                            runCatching {
                                                sendUdpDatagram(defSock, probeBytes, probeBytes.size, deferred)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    tick += 1
                    delay(220L)
                }
            }
        }
        if (failReliableControls) {
            failAllReliableControlsToFallback(applyCooldown = false)
        }
        if (notifyInactive) {
            onUdpInactive()
        }
        resyncSrflx?.let { (cands, kind, delta) ->
            onSrflxUpdated(cands, kind, delta, candidateGeneration)
        }
    }

    fun isMediaActive(): Boolean =
        !closed.get() && signaledActive.get() && verifiedPeer != null

    fun sendKcpDatagram(compoundKcp: ByteArray): Boolean {
        if (closed.get() || !signaledActive.get() || verifiedPeer == null) return false
        val key = sessionKeyBytes ?: return false
        val pktBytes = runCatching { encodeOrbuKcpPacket(key, compoundKcp) }.getOrNull() ?: return false
        dispatchControlDatagram(pktBytes)
        return true
    }

    private val cameraFrameIdCounter = AtomicInteger(0)

    fun sendCameraVideoPacket(orbcPayload: ByteArray): Boolean {
        if (closed.get() || !signaledActive.get() || verifiedPeer == null) return false
        val key = sessionKeyBytes ?: return false
        if (orbcPayload.size <= 16) return false
        val chunkCount = (orbcPayload.size + ORBU_CAMERA_MAX_SLICE_BYTES - 1) / ORBU_CAMERA_MAX_SLICE_BYTES
        if (chunkCount < 1 || chunkCount > 256) return false
        val frameId = cameraFrameIdCounter.incrementAndGet() and 0xFFFF
        val packets = ArrayList<ByteArray>(chunkCount)
        var offset = 0
        for (idx in 0 until chunkCount) {
            val len = minOf(ORBU_CAMERA_MAX_SLICE_BYTES, orbcPayload.size - offset)
            val pkt = runCatching {
                encodeOrbuCameraChunkPacket(key, frameId, idx, chunkCount, orbcPayload, offset, len)
            }.getOrNull() ?: return false
            packets.add(pkt)
            offset += len
        }
        runCatching {
            txExecutor.execute {
                if (closed.get()) return@execute
                val peer = verifiedPeer ?: return@execute
                val fallbackSock = socket?.takeIf { !it.isClosed } ?: return@execute
                val activeSock = verifiedSocket?.takeIf { !it.isClosed }
                    ?: socketsForProbingTarget(peer, fallbackSock).firstOrNull()
                    ?: fallbackSock
                for (pkt in packets) {
                    if (closed.get()) break
                    runCatching {
                        sendUdpDatagram(activeSock, pkt, pkt.size, peer)
                    }
                }
            }
        }
        return true
    }

    fun sendMicAudioDatagram(orbaPayload: ByteArray): Boolean {
        if (closed.get() || !signaledActive.get() || verifiedPeer == null) return false
        val key = sessionKeyBytes ?: return false
        val tok = tokenBytes ?: return false
        val pktBytes = runCatching { encodeOrbuMicAudioPacket(key, tok, orbaPayload) }.getOrNull() ?: return false
        dispatchControlDatagram(pktBytes)
        return true
    }

    fun canSendDirectControl(): Boolean =
        !closed.get() &&
            signaledActive.get() &&
            supportsDirectControl &&
            verifiedPeer != null &&
            sessionKeyBytes != null &&
            tokenBytes != null

    private fun dispatchControlDatagram(pktBytes: ByteArray) {
        if (closed.get()) return
        runCatching {
            txExecutor.execute {
                if (closed.get()) return@execute
                val peer = verifiedPeer ?: return@execute
                val fallbackSock = socket?.takeIf { !it.isClosed } ?: return@execute
                val activeSock = verifiedSocket?.takeIf { !it.isClosed }
                    ?: socketsForProbingTarget(peer, fallbackSock).firstOrNull()
                    ?: fallbackSock
                runCatching {
                    sendUdpDatagram(activeSock, pktBytes, pktBytes.size, peer)
                }
            }
        }
    }

    private fun nextNonZeroControlSeq(): Long {
        while (true) {
            val seq = controlSeq.getAndIncrement().toLong() and 0xFFFFFFFFL
            if (seq != 0L) return seq
        }
    }

    private fun drainReliableControlsToFallbackLocked(applyCooldown: Boolean): List<() -> Unit> {
        if (applyCooldown) {
            reliableControlCooldownUntilMs = monoMs() + 2_000L
        }
        val fallbacks = ArrayList<() -> Unit>()
        val active = inFlightReliableControl
        if (active != null) {
            inFlightReliableControl = null
            active.retryJob?.cancel()
            active.onFallback?.let(fallbacks::add)
        }
        while (reliableControlQueue.isNotEmpty()) {
            val item = reliableControlQueue.removeFirst()
            item.onFallback?.let(fallbacks::add)
        }
        return fallbacks
    }

    private fun failAllReliableControlsToFallback(applyCooldown: Boolean) {
        synchronized(reliableControlLock) {
            val fallbacks = drainReliableControlsToFallbackLocked(applyCooldown)
            for (fb in fallbacks) {
                fb.invoke()
            }
        }
    }

    private fun stepReliableControlQueueLocked(
        nowMs: Long,
    ): Pair<Pair<Long, ByteArray>?, List<() -> Unit>> {
        if (inFlightReliableControl != null || reliableControlQueue.isEmpty()) {
            return null to emptyList()
        }
        if (!canSendDirectControl() || nowMs < reliableControlCooldownUntilMs) {
            return null to drainReliableControlsToFallbackLocked(applyCooldown = false)
        }
        val key = sessionKeyBytes
        val tok = tokenBytes
        if (key == null || tok == null) {
            return null to drainReliableControlsToFallbackLocked(applyCooldown = false)
        }
        val fallbacks = ArrayList<() -> Unit>()
        while (reliableControlQueue.isNotEmpty()) {
            val next = reliableControlQueue.removeFirst()
            val seq = nextNonZeroControlSeq()
            val pktBytes = runCatching {
                encodeOrbuDirectControlPacket(
                    sessionKey = key,
                    tokenBytes = tok,
                    controlSeq = seq,
                    jsonBytes = next.jsonBytes,
                    requiresAck = true,
                )
            }.getOrNull()
            if (pktBytes == null) {
                next.onFallback?.let(fallbacks::add)
                continue
            }
            inFlightReliableControl = InFlightReliableControl(
                seq = seq,
                packetBytes = pktBytes,
                onAcked = next.onAcked,
                onFallback = next.onFallback,
            )
            return (seq to pktBytes) to fallbacks
        }
        return null to fallbacks
    }

    private fun scheduleReliableControlRetry(seq: Long) {
        val job = scope.launch(Dispatchers.IO) {
            val delays = longArrayOf(28L, 42L, 65L)
            for (i in delays.indices) {
                delay(delays[i])
                if (closed.get()) return@launch
                var retryBytes: ByteArray? = null
                var stopLoop = false
                synchronized(reliableControlLock) {
                    val active = inFlightReliableControl
                    if (active == null || active.seq != seq) {
                        stopLoop = true
                        return@synchronized
                    }
                    if (!canSendDirectControl()) {
                        val fallbacks = drainReliableControlsToFallbackLocked(applyCooldown = false)
                        for (fb in fallbacks) {
                            fb.invoke()
                        }
                        stopLoop = true
                        return@synchronized
                    }
                    if (i < delays.lastIndex) {
                        retryBytes = active.packetBytes
                    } else {
                        val fallbacks = drainReliableControlsToFallbackLocked(applyCooldown = true)
                        for (fb in fallbacks) {
                            fb.invoke()
                        }
                        stopLoop = true
                    }
                }
                retryBytes?.let { dispatchControlDatagram(it) }
                if (stopLoop) return@launch
            }
        }
        synchronized(reliableControlLock) {
            if (inFlightReliableControl?.seq == seq) {
                inFlightReliableControl?.retryJob = job
            } else {
                job.cancel()
            }
        }
    }

    /**
     * Sends `host.desktop.input` or `host.desktop.frame.ack` directly over the active P2P UDP socket
     * on a dedicated non-UI high-priority sender thread (bypassing overseas Relay WebSocket TCP & main-thread locks).
     * Discrete inputs (`requiresAck = true`) serialize through a 1-in-flight stop-and-wait FIFO queue
     * so retransmissions and E2EE fallback strictly preserve causal button down/up ordering.
     */
    fun sendDirectControl(
        payload: JsonObject,
        requiresAck: Boolean,
        onAcked: (() -> Unit)? = null,
        onFallback: (() -> Unit)? = null,
    ): Boolean {
        val jsonBytes = payload.toString().toByteArray(Charsets.UTF_8)
        if (!requiresAck) {
            if (!canSendDirectControl()) return false
            val key = sessionKeyBytes ?: return false
            val tok = tokenBytes ?: return false
            if (ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + tok.size + 4 + jsonBytes.size + ORBU_TAG_BYTES > ORBU_MAX_DATAGRAM_BYTES) {
                return false
            }
            val seq = nextNonZeroControlSeq()
            val pktBytes = runCatching {
                encodeOrbuDirectControlPacket(
                    sessionKey = key,
                    tokenBytes = tok,
                    controlSeq = seq,
                    jsonBytes = jsonBytes,
                    requiresAck = false,
                )
            }.getOrNull() ?: return false
            dispatchControlDatagram(pktBytes)
            return true
        }

        var packetToSend: Pair<Long, ByteArray>? = null
        val accepted = synchronized(reliableControlLock) {
            val now = monoMs()
            val tok = tokenBytes
            val fitsMtu = tok != null &&
                (ORBU_CONTROL_HEADER_BYTES + ORBU_NONCE_BYTES + tok.size + 4 + jsonBytes.size + ORBU_TAG_BYTES <= ORBU_MAX_DATAGRAM_BYTES)
            val readyForUdp = fitsMtu && canSendDirectControl() && now >= reliableControlCooldownUntilMs
            if (inFlightReliableControl == null && reliableControlQueue.isEmpty()) {
                if (!readyForUdp) {
                    return@synchronized false
                }
            }
            if (!fitsMtu) {
                val fallbacks = drainReliableControlsToFallbackLocked(applyCooldown = false)
                for (fb in fallbacks) {
                    fb.invoke()
                }
                return@synchronized false
            }
            reliableControlQueue.addLast(
                QueuedReliableControl(
                    jsonBytes = jsonBytes,
                    onAcked = onAcked,
                    onFallback = onFallback,
                ),
            )
            val (pkt, fallbacks) = stepReliableControlQueueLocked(now)
            packetToSend = pkt
            for (fb in fallbacks) {
                fb.invoke()
            }
            true
        }
        if (!accepted) {
            return false
        }
        packetToSend?.let { (seq, pktBytes) ->
            dispatchControlDatagram(pktBytes)
            scheduleReliableControlRetry(seq)
        }
        return true
    }

    // A keepalive must not allocate a newer nomination sequence for a tuple just replaced by another RX thread.
    @Synchronized
    private fun sendImmediateProbeTo(sock: DatagramSocket, peerAddress: SocketAddress) {
        val nominate = explicitNomination && signaledActive.get() &&
            verifiedSocket === sock && verifiedPeer == peerAddress
        val probeBytes = encodeProbeDatagram(monoMs(), nominate) ?: return
        runCatching {
            sendUdpDatagram(sock, probeBytes, probeBytes.size, peerAddress)
        }
    }

    private fun isPeerPenalized(ip: String?, nowMs: Long): Boolean {
        val key = ip?.lowercase() ?: return false
        val until = penalizedPeerIps[key] ?: return false
        if (nowMs >= until) {
            penalizedPeerIps.remove(key)
            return false
        }
        return true
    }

    // Primary, overlay and birthday sockets have independent readers. Serialize selection and the first PING.
    @Synchronized
    private fun noteVerifiedInbound(
        sock: DatagramSocket,
        peerAddress: SocketAddress,
        nowMs: Long,
        fromMediaPacket: Boolean = false,
    ): Boolean {
        if (closed.get() || sock.isClosed) return false
        val newIp = (peerAddress as? InetSocketAddress)?.address?.hostAddress
        if (fromMediaPacket && newIp != null) {
            penalizedPeerIps.remove(newIp.lowercase())
        } else if (isPeerPenalized(newIp, nowMs)) {
            return false
        }
        val existing = verifiedPeer
        val curSock = verifiedSocket
        if (existing != null && (existing != peerAddress || curSock !== sock)) {
            val curIp = (existing as? InetSocketAddress)?.address?.hostAddress.orEmpty()
            val remote = remoteDesktopCandidatePriorityRank(newIp.orEmpty())
            val currentRemote = remoteDesktopCandidatePriorityRank(curIp)
            val local = if (sock === overlaySocket) 3 else 1
            val currentLocal = if (curSock === overlaySocket) 3 else 1
            val legacyMedia = fromMediaPacket && !explicitNomination && remote == currentRemote
            if (!legacyMedia && !decidePathNomination(PathEvent.PROBE, nowMs - lastInboundMs,
                    remote, local, currentRemote, currentLocal).first) return false
        }
        val sockChanged = curSock != null && curSock !== sock
        val changed = existing != peerAddress || sockChanged
        lastInboundMs = nowMs
        verifiedPeer = peerAddress
        verifiedSocket = sock
        val becameActive = signaledActive.compareAndSet(false, true)
        if (changed && !fromMediaPacket) {
            lastMediaInboundMs = 0L
        }
        if (becameActive || changed) {
            peerActivatedAtMs = nowMs
            teardownBirthdayState(keepSocket = sock) // Restore normal TTL before the first nomination.
            if (explicitNomination) sendImmediateProbeTo(sock, peerAddress)
            val viaOverlay = overlaySocket != null && sock === overlaySocket
            onUdpPeerUpdated(isPhysicalLanUdpPeer(newIp, viaOverlaySocket = viaOverlay))
        }
        if (becameActive) {
            onUdpActive()
        }
        return changed
    }

    private fun sendNackIfNeeded(sock: DatagramSocket, peerAddress: SocketAddress, key: ByteArray, nowMs: Long) {
        val tok = tokenBytes ?: return
        val missing = reassembler.drainPendingNacks(
            nowMs = nowMs,
            minRetryGapMs = currentNackRetryGapMs(),
            waitingForKeyframe = isWaitingForKeyframeProvider(),
        )
        if (missing.isEmpty()) return
        // A late chunk on a losing socket must not move the Host back via its authenticated NACK.
        val dest = verifiedPeer ?: peerAddress
        val activeSock = verifiedSocket ?: sock
        for (batch in missing.chunked(ORBU_MAX_NACK_ENTRIES)) {
            val pktBytes = runCatching { encodeOrbuNackPacket(key, tok, batch) }.getOrNull() ?: continue
            runCatching {
                sendUdpDatagram(activeSock, pktBytes, pktBytes.size, dest)
            }
        }
    }

    private fun deliverOrderedMediaFrame(frame: RemoteDesktopMediaFrame, nowMs: Long) {
        if (frame.keyframe) {
            reassembler.dropOlderThan(frame.seq)
        }
        flushExpiredHeldFrames(nowMs)
        val toEmit = ArrayList<RemoteDesktopMediaFrame>(4)
        synchronized(holdLock) {
            if (frame.keyframe) {
                // Keyframe starts a clean GOP: drop superseded older held delta frames instead of emitting broken gaps!
                val iter = heldFrames.iterator()
                while (iter.hasNext()) {
                    val item = iter.next()
                    if (item.frame.seq <= frame.seq) {
                        iter.remove()
                    } else {
                        break
                    }
                }
                toEmit.add(frame)
                val postIter = heldFrames.iterator()
                while (postIter.hasNext()) {
                    val next = postIter.next()
                    if (!reassembler.hasOlderIncompleteFrame(next.frame.seq)) {
                        postIter.remove()
                        toEmit.add(next.frame)
                    } else {
                        break
                    }
                }
            } else if (reassembler.hasOlderIncompleteFrame(frame.seq)) {
                if (heldFrames.size >= REMOTE_DESKTOP_UDP_MAX_HELD_FRAMES) {
                    toEmit.add(heldFrames.removeAt(0).frame)
                }
                heldFrames.add(HeldMediaFrame(frame, nowMs))
                heldFrames.sortBy { it.frame.seq }
            } else {
                val iter = heldFrames.iterator()
                while (iter.hasNext()) {
                    val item = iter.next()
                    if (item.frame.seq <= frame.seq) {
                        iter.remove()
                        if (item.frame.seq < frame.seq) {
                            toEmit.add(item.frame)
                        }
                    } else {
                        break
                    }
                }
                toEmit.add(frame)
                val postIter = heldFrames.iterator()
                while (postIter.hasNext()) {
                    val next = postIter.next()
                    if (!reassembler.hasOlderIncompleteFrame(next.frame.seq)) {
                        postIter.remove()
                        toEmit.add(next.frame)
                    } else {
                        break
                    }
                }
            }
        }
        for (f in toEmit) {
            onMediaFrame(f)
        }
    }

    private fun flushExpiredHeldFrames(nowMs: Long) {
        val holdLimitMs = currentReorderHoldMs()
        val expired: List<RemoteDesktopMediaFrame> = synchronized(holdLock) {
            if (heldFrames.isEmpty()) return
            val out = ArrayList<RemoteDesktopMediaFrame>(heldFrames.size)
            val iter = heldFrames.iterator()
            while (iter.hasNext()) {
                val item = iter.next()
                if (nowMs - item.storedAtMs >= holdLimitMs) {
                    iter.remove()
                    out.add(item.frame)
                } else {
                    break
                }
            }
            out
        }
        for (f in expired) {
            onMediaFrame(f)
        }
    }

    private fun flushAllHeldFrames() {
        val remaining: List<RemoteDesktopMediaFrame> = synchronized(holdLock) {
            if (heldFrames.isEmpty()) return
            val out = heldFrames.map { it.frame }
            heldFrames.clear()
            out
        }
        for (f in remaining) {
            onMediaFrame(f)
        }
    }

    private fun processInboundOrbuDatagram(
        sock: DatagramSocket,
        peerAddress: SocketAddress,
        rawData: ByteArray,
        rawLen: Int,
    ) {
        val key = sessionKeyBytes ?: return
        val decoded = decodeOrbuPacket(key, rawData, rawLen) ?: return
        val now = monoMs()
        when (decoded) {
            is OrbuDecodedPacket.Control -> {
                val expected = tokenBytes
                if (
                    (decoded.kind == ORBU_KIND_PONG || decoded.kind == ORBU_KIND_PROBE) &&
                    expected != null &&
                    (decoded.plaintext.contentEquals(expected) ||
                        (decoded.plaintext.size == expected.size + 4 &&
                            decoded.plaintext.copyOfRange(0, expected.size).contentEquals(expected)))
                ) {
                    var echoedSeq = -1L
                    if (decoded.plaintext.size == expected.size + 4) {
                        echoedSeq = ByteBuffer.wrap(decoded.plaintext, expected.size, 4)
                            .order(ByteOrder.BIG_ENDIAN)
                            .int.toLong() and 0xFFFFFFFFL
                        if (decoded.kind == ORBU_KIND_PONG && echoedSeq > 0L) {
                            val sentAt = probeSentAtMs.remove(echoedSeq)
                            if (sentAt != null) {
                                val rtt = (now - sentAt).coerceIn(0L, 9_999L).toInt()
                                latestRttMs = rtt.coerceIn(1, 1_000)
                                onRttMs(rtt)
                            }
                        }
                    }
                    val peerChanged = noteVerifiedInbound(sock, peerAddress, now)
                    val alreadyNominated = peerChanged && explicitNomination
                    if (!alreadyNominated && (peerChanged || echoedSeq == 0L || decoded.kind == ORBU_KIND_PROBE)) {
                        sendImmediateProbeTo(sock, peerAddress)
                    }
                } else if (
                    decoded.kind == ORBU_KIND_CONTROL_ACK &&
                    expected != null &&
                    decoded.plaintext.size == expected.size + 4 &&
                    decoded.plaintext.copyOfRange(0, expected.size).contentEquals(expected)
                ) {
                    val ackSeq = ByteBuffer.wrap(decoded.plaintext, expected.size, 4)
                        .order(ByteOrder.BIG_ENDIAN)
                        .int.toLong() and 0xFFFFFFFFL
                    noteVerifiedInbound(sock, peerAddress, now)
                    var ackedCallback: (() -> Unit)? = null
                    var nextPacketToSend: Pair<Long, ByteArray>? = null
                    synchronized(reliableControlLock) {
                        val active = inFlightReliableControl
                        if (active != null && active.seq == ackSeq) {
                            inFlightReliableControl = null
                            active.retryJob?.cancel()
                            ackedCallback = active.onAcked
                            val (pkt, fallbacks) = stepReliableControlQueueLocked(now)
                            nextPacketToSend = pkt
                            for (fb in fallbacks) {
                                fb.invoke()
                            }
                        }
                    }
                    ackedCallback?.invoke()
                    nextPacketToSend?.let { (nextSeq, pktBytes) ->
                        dispatchControlDatagram(pktBytes)
                        scheduleReliableControlRetry(nextSeq)
                    }
                }
            }
            is OrbuDecodedPacket.DirectControl -> Unit
            is OrbuDecodedPacket.MediaChunk -> {
                val assembled = reassembler.offer(decoded, now)
                val provesMtuOrFrame = assembled != null || rawLen > 940
                if (provesMtuOrFrame) {
                    lastMediaInboundMs = now
                }
                noteVerifiedInbound(sock, peerAddress, now, fromMediaPacket = provesMtuOrFrame)
                sendNackIfNeeded(sock, peerAddress, key, now)
                val bytes = assembled ?: return
                val frame = runCatching { decodeRemoteDesktopMediaFrame(bytes) }.getOrNull() ?: return
                deliverOrderedMediaFrame(frame, now)
            }
            is OrbuDecodedPacket.Audio -> {
                lastMediaInboundMs = now
                noteVerifiedInbound(sock, peerAddress, now, fromMediaPacket = true)
                val audio = runCatching { decodeRemoteDesktopAudioPacket(decoded.orbaPayload) }.getOrNull() ?: return
                onAudioPacket(audio)
            }
            is OrbuDecodedPacket.Kcp -> {
                noteVerifiedInbound(sock, peerAddress, now, fromMediaPacket = true)
                onKcpPacket(decoded.compoundKcp)
            }
        }
    }

    private fun startReceiveLoopLocked(sock: DatagramSocket, kind: Int = 0) {
        when (kind) {
            1 -> overlayReceiveJob?.cancel()
            2 -> ipv6ReceiveJob?.cancel()
            else -> receiveJob?.cancel()
        }
        val job = scope.launch(Dispatchers.IO) {
            val buffer = ByteArray(2048)
            val packet = DatagramPacket(buffer, buffer.size)
            while (isActive && !closed.get() && !sock.isClosed) {
                try {
                    packet.length = buffer.size
                    sock.receive(packet)
                } catch (_: Exception) {
                    if (closed.get() || sock.isClosed) break
                    continue
                }
                if (isStunBindingDatagram(packet.data, packet.length)) {
                    val stunResp = decodeStunBindingResponseDatagram(packet.data, packet.length)
                    if (stunResp != null) {
                        val (txHex, mappedIp, mappedPort) = stunResp
                        val pendingMeta = pendingStunTx.remove(txHex)
                        if (pendingMeta != null) {
                            val (srvKey, sendOrder) = pendingMeta
                            val prevEntry = srflxSamples.firstOrNull { it.serverKey == srvKey }
                            val effectiveOrder = if (prevEntry != null && prevEntry.ip == mappedIp && prevEntry.port == mappedPort) {
                                prevEntry.sendOrder
                            } else {
                                sendOrder
                            }
                            srflxSamples.removeAll { it.serverKey == srvKey }
                            srflxSamples.add(StunSampleEntry(srvKey, mappedIp, mappedPort, effectiveOrder))
                            val pool = effectiveSrflxSamples()
                            val (natKindCls, delta) = classifyMobileStunSamples(
                                pool.map { it.ip to it.port },
                                pool.map { it.serverKey },
                            )
                            detectedNatKind = natKindCls
                            detectedPortDelta = delta
                            onSrflxUpdated(mergedCandidatesWithSrflx(), natKindCls, delta, candidateGeneration)
                            reconcileBirthdayPunch()
                        }
                    }
                    continue
                }
                processInboundOrbuDatagram(sock, packet.socketAddress, packet.data, packet.length)
            }
        }
        when (kind) {
            1 -> overlayReceiveJob = job
            2 -> ipv6ReceiveJob = job
            else -> receiveJob = job
        }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        synchronized(birthdayLock) { exhaustedBirthdaySignature = "" }
        teardownBirthdayState(keepSocket = null)
        synchronized(lock) {
            probeJob?.cancel()
            probeJob = null
            recoveryJob?.cancel()
            recoveryJob = null
            receiveJob?.cancel()
            receiveJob = null
            ipv6ReceiveJob?.cancel()
            ipv6ReceiveJob = null
            overlayReceiveJob?.cancel()
            overlayReceiveJob = null
            runCatching { socket?.close() }
            runCatching { ipv6Socket?.close() }
            runCatching { overlaySocket?.close() }
            socket = null
            ipv6Socket = null
            overlaySocket = null
            currentOffer = null
            sessionKeyBytes = null
            tokenBytes = null
            remoteTargets = emptyList()
            verifiedPeer = null
            verifiedSocket = null
            supportsDirectControl = false
            needsReprobe = true
            synchronized(reliableControlLock) {
                inFlightReliableControl?.retryJob?.cancel()
                inFlightReliableControl = null
                reliableControlQueue.clear()
                reliableControlCooldownUntilMs = 0L
            }
            signaledActive.set(false)
            flushAllHeldFrames()
            reassembler.clear()
            runCatching { txExecutor.shutdownNow() }
        }
    }
}

// ── Annex-B H.264 / HEVC NALU Extraction & Hardware/Bitmap Decoder ──

internal data class AnnexBNalu(
    val type: Int,
    val bytesWithStartCode: ByteArray,
)

internal fun extractAnnexBNalus(data: ByteArray, isHevc: Boolean = false): List<AnnexBNalu> {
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
        if (isHevc && payloadStart + 1 >= nextStart) continue
        val nalHeader = data[payloadStart].toInt() and 0xFF
        val nalType = if (isHevc) (nalHeader ushr 1) and 0x3F else nalHeader and 0x1F
        val payloadLen = nextStart - payloadStart
        val canonical = ByteArray(4 + payloadLen)
        canonical[3] = 1
        data.copyInto(canonical, 4, payloadStart, nextStart)
        nalus.add(AnnexBNalu(type = nalType, bytesWithStartCode = canonical))
    }
    return nalus
}

internal fun extractAvcCodecConfig(annexB: ByteArray): Pair<ByteArray, ByteArray>? {
    val nalus = extractAnnexBNalus(annexB, isHevc = false)
    val sps = nalus.firstOrNull { it.type == 7 }?.bytesWithStartCode ?: return null
    val pps = nalus.firstOrNull { it.type == 8 }?.bytesWithStartCode ?: return null
    return sps to pps
}

internal fun extractHevcCodecConfig(annexB: ByteArray): ByteArray? {
    val nalus = extractAnnexBNalus(annexB, isHevc = true)
    val vps = nalus.firstOrNull { it.type == 32 }?.bytesWithStartCode ?: return null
    val sps = nalus.firstOrNull { it.type == 33 }?.bytesWithStartCode ?: return null
    val pps = nalus.firstOrNull { it.type == 34 }?.bytesWithStartCode ?: return null
    val combined = ByteArray(vps.size + sps.size + pps.size)
    vps.copyInto(combined, 0)
    sps.copyInto(combined, vps.size)
    pps.copyInto(combined, vps.size + sps.size)
    return combined
}

internal class RemoteDesktopDecoder(
    private val onFrameAck: (sessionId: String, lastSeq: Long, decodeMs: Double, requestKeyframe: Boolean, actuallyDecoded: Boolean) -> Unit,
    private val onVideoGeometry: (width: Int, height: Int, codec: String) -> Unit,
    private val onJpegFrame: (ImageBitmap?) -> Unit,
    private val onSurfaceBroken: () -> Unit = {},
) {
    private val executor = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "orbis-remote-desktop-decoder").apply { isDaemon = true }
    }
    private val closed = AtomicBoolean(false)
    private val queuedTasks = AtomicInteger(0)
    private val awaitingKeyframeFlag = AtomicBoolean(true)

    val isAwaitingKeyframe: Boolean
        get() = awaitingKeyframeFlag.get()

    // Decoder thread-confined state:
    private var activeSessionId: String? = null
    private var surface: Surface? = null
    private var mediaCodec: MediaCodec? = null
    private var configuredMime: String? = null
    private var configuredWidth = 0
    private var configuredHeight = 0
    private var cachedSps: ByteArray? = null
    private var cachedPps: ByteArray? = null
    private var cachedHevcCsd0: ByteArray? = null
    private var pendingSurfaceKeyframe: RemoteDesktopMediaFrame? = null
    private var configuredSps: ByteArray? = null
    private var configuredPps: ByteArray? = null
    private var configuredHevcCsd0: ByteArray? = null
    private var waitingForKeyframe: Boolean = true
        set(value) {
            field = value
            awaitingKeyframeFlag.set(value)
        }
    private var consecutiveUnrenderedKeyframes = 0
    private var consecutiveUnrenderedFrames = 0
    private var lastProcessedSeq = -1L
    private var lastDecodedH264Seq = -1L
    private var hadJpegBitmap = false
    private var backgroundSuspended = false
    private var pendingSurfaceKeyframeAcked = false
    private var lastGoodKeyframe: RemoteDesktopMediaFrame? = null
    private var lastGoodSps: ByteArray? = null
    private var lastGoodPps: ByteArray? = null
    private var lastGoodHevcCsd0: ByteArray? = null
    private val bufferInfo = MediaCodec.BufferInfo()

    private fun resumeOnValidSurfaceInternal(sid: String) {
        val pendingKf = pendingSurfaceKeyframe
        val pendingAlreadyAcked = pendingSurfaceKeyframeAcked
        pendingSurfaceKeyframe = null
        pendingSurfaceKeyframeAcked = false
        val cachedKf = pendingKf ?: lastGoodKeyframe
        if (cachedKf != null) {
            if (cachedKf.codec == "hevc") {
                if (cachedHevcCsd0 == null) cachedHevcCsd0 = lastGoodHevcCsd0
            } else {
                if (cachedSps == null) cachedSps = lastGoodSps
                if (cachedPps == null) cachedPps = lastGoodPps
            }
            val latestSeenSeq = lastProcessedSeq
            val hasNewerSeq = latestSeenSeq > cachedKf.seq
            val isReplay = pendingKf == null || pendingAlreadyAcked || hasNewerSeq
            lastProcessedSeq = cachedKf.seq - 1L
            decodeInternal(sid, cachedKf, isReplay = isReplay, suppressErrorAck = hasNewerSeq)
            if (hasNewerSeq) {
                lastProcessedSeq = maxOf(lastProcessedSeq, latestSeenSeq)
                lastDecodedH264Seq = -1L
                waitingForKeyframe = true
                onFrameAck(sid, lastProcessedSeq, 0.0, true, false)
            }
        } else if (lastProcessedSeq >= 0L) {
            waitingForKeyframe = true
            onFrameAck(sid, lastProcessedSeq, 0.0, true, false)
        }
    }

    fun setBackgroundSuspended(suspended: Boolean) {
        if (closed.get()) return
        executor.execute {
            if (backgroundSuspended == suspended) return@execute
            backgroundSuspended = suspended
            if (suspended) {
                releaseCodecInternal()
                waitingForKeyframe = true
                lastDecodedH264Seq = -1L
                return@execute
            }
            val sid = activeSessionId
            val curSurface = surface
            if (sid != null && curSurface != null && curSurface.isValid) {
                resumeOnValidSurfaceInternal(sid)
            }
        }
    }

    fun resetForSession(sessionId: String?, clearSurface: Boolean = false) {
        if (closed.get()) return
        executor.execute {
            releaseCodecInternal()
            if (clearSurface) {
                surface = null
            }
            activeSessionId = sessionId
            cachedSps = null
            cachedPps = null
            cachedHevcCsd0 = null
            pendingSurfaceKeyframe = null
            pendingSurfaceKeyframeAcked = false
            lastGoodKeyframe = null
            lastGoodSps = null
            lastGoodPps = null
            lastGoodHevcCsd0 = null
            waitingForKeyframe = true
            consecutiveUnrenderedKeyframes = 0
            consecutiveUnrenderedFrames = 0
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
            if (surface === nextSurface && (nextSurface == null || (nextSurface.isValid && mediaCodec != null))) {
                return@execute
            }
            releaseCodecInternal()
            surface = nextSurface
            waitingForKeyframe = true
            lastDecodedH264Seq = -1L
            val sid = activeSessionId
            if (!backgroundSuspended && nextSurface != null && nextSurface.isValid && sid != null) {
                resumeOnValidSurfaceInternal(sid)
            }
        }
    }

    fun ensureSurfaceAttached(candidate: Surface) {
        if (closed.get()) return
        executor.execute {
            val cur = surface
            if (cur === candidate && cur.isValid) return@execute
            if (!candidate.isValid) return@execute
            releaseCodecInternal()
            surface = candidate
            waitingForKeyframe = true
            lastDecodedH264Seq = -1L
            val sid = activeSessionId
            if (!backgroundSuspended && sid != null) {
                resumeOnValidSurfaceInternal(sid)
            }
        }
    }

    fun detachSurface(leavingSurface: Surface?) {
        if (closed.get()) return
        executor.execute {
            if (leavingSurface != null && surface !== leavingSurface) {
                // Another TextureView already attached a newer Surface; never clobber it!
                return@execute
            }
            if (surface == null) return@execute
            releaseCodecInternal()
            surface = null
            waitingForKeyframe = true
            lastDecodedH264Seq = -1L
        }
    }

    fun submitFrame(sessionId: String, frame: RemoteDesktopMediaFrame) {
        if (closed.get()) return
        val pending = queuedTasks.incrementAndGet()
        if (pending > REMOTE_DESKTOP_DECODER_MAX_PENDING_FRAMES && !frame.keyframe && (frame.codec == "h264" || frame.codec == "hevc")) {
            // Absorb normal 60/120fps frame bursts; only shed when queue exceeds backlog cap.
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

    private fun decodeInternal(
        sessionId: String,
        frame: RemoteDesktopMediaFrame,
        isReplay: Boolean = false,
        suppressErrorAck: Boolean = false,
    ) {
        if (closed.get()) return
        if (activeSessionId != null && activeSessionId != sessionId) return
        if (activeSessionId == null) activeSessionId = sessionId

        if (frame.seq <= lastProcessedSeq) {
            // Duplicate arrival across UDP P2P + E2EE fallback.
            return
        }
        val prevSeq = lastProcessedSeq
        lastProcessedSeq = frame.seq

        if (backgroundSuspended) {
            if (frame.codec == "hevc") {
                extractHevcCodecConfig(frame.data)?.let { csd0 ->
                    cachedHevcCsd0 = csd0
                }
                val csd0 = cachedHevcCsd0
                if (frame.keyframe && csd0 != null) {
                    pendingSurfaceKeyframe = frame
                    pendingSurfaceKeyframeAcked = true
                    lastGoodKeyframe = frame
                    lastGoodHevcCsd0 = csd0
                }
            } else if (frame.codec == "h264") {
                extractAvcCodecConfig(frame.data)?.let { (sps, pps) ->
                    cachedSps = sps
                    cachedPps = pps
                }
                val sps = cachedSps
                val pps = cachedPps
                if (frame.keyframe && sps != null && pps != null) {
                    pendingSurfaceKeyframe = frame
                    pendingSurfaceKeyframeAcked = true
                    lastGoodKeyframe = frame
                    lastGoodSps = sps
                    lastGoodPps = pps
                }
            }
            waitingForKeyframe = true
            onFrameAck(sessionId, frame.seq, 0.0, false, false)
            return
        }

        if (frame.codec == "jpeg") {
            val t0 = SystemClock.elapsedRealtimeNanos()
            val bitmap = runCatching {
                BitmapFactory.decodeByteArray(frame.data, 0, frame.data.size)
            }.getOrNull()
            val decodeMs = (SystemClock.elapsedRealtimeNanos() - t0) / 1_000_000.0
            if (bitmap != null) {
                waitingForKeyframe = false
                hadJpegBitmap = true
                onVideoGeometry(bitmap.width, bitmap.height, "jpeg")
                onJpegFrame(bitmap.asImageBitmap())
            }
            if (!isReplay) {
                onFrameAck(sessionId, frame.seq, decodeMs, false, bitmap != null)
            }
            return
        }

        // Hardware Annex-B decode path (H.264 / HEVC):
        val isHevc = frame.codec == "hevc"
        val mimeType = if (isHevc) MediaFormat.MIMETYPE_VIDEO_HEVC else MediaFormat.MIMETYPE_VIDEO_AVC
        if (isHevc) {
            extractHevcCodecConfig(frame.data)?.let { csd0 ->
                cachedHevcCsd0 = csd0
            }
        } else {
            extractAvcCodecConfig(frame.data)?.let { (sps, pps) ->
                cachedSps = sps
                cachedPps = pps
            }
        }

        val targetSurface = surface
        val csd0 = if (isHevc) cachedHevcCsd0 else cachedSps
        val csd1 = if (isHevc) null else cachedPps
        val hasValidCsd = if (isHevc) csd0 != null else (csd0 != null && csd1 != null)
        if (targetSurface == null || !targetSurface.isValid || !hasValidCsd) {
            if (frame.keyframe && hasValidCsd) {
                pendingSurfaceKeyframe = frame
                pendingSurfaceKeyframeAcked = false
            }
            waitingForKeyframe = true
            if (!suppressErrorAck) {
                onFrameAck(sessionId, frame.seq, 0.0, true, false)
            }
            return
        }

        val hasSeqGap = (lastDecodedH264Seq >= 0L && frame.seq != lastDecodedH264Seq + 1L) ||
            (prevSeq >= 0L && frame.seq != prevSeq + 1L && !frame.keyframe)
        if ((waitingForKeyframe || hasSeqGap) && !frame.keyframe) {
            waitingForKeyframe = true
            if (!suppressErrorAck) {
                onFrameAck(sessionId, frame.seq, 0.0, true, false)
            }
            return
        }
        pendingSurfaceKeyframe = null
        pendingSurfaceKeyframeAcked = false

        val t0 = SystemClock.elapsedRealtimeNanos()
        try {
            val csdChanged = if (isHevc) {
                configuredHevcCsd0?.contentEquals(csd0!!) != true
            } else {
                configuredSps?.contentEquals(csd0!!) != true || configuredPps?.contentEquals(csd1!!) != true
            }
            val needsReconfigure = mediaCodec == null ||
                configuredMime != mimeType ||
                configuredWidth != frame.width ||
                configuredHeight != frame.height ||
                csdChanged
            if (needsReconfigure) {
                configureCodecInternal(mimeType, frame.width, frame.height, csd0!!, csd1, targetSurface)
            }
            val codec = mediaCodec ?: run {
                waitingForKeyframe = true
                if (!suppressErrorAck) {
                    onFrameAck(sessionId, frame.seq, 0.0, true, false)
                }
                return
            }

            val inIndex = codec.dequeueInputBuffer(15_000L)
            if (inIndex < 0) {
                // Drain output and ask for IDR if input ring saturated.
                drainOutputBuffers(codec)
                if (!frame.keyframe) {
                    waitingForKeyframe = true
                    if (!suppressErrorAck) {
                        onFrameAck(sessionId, frame.seq, 0.0, true, false)
                    }
                    return
                }
                val retryIndex = codec.dequeueInputBuffer(15_000L)
                if (retryIndex < 0) {
                    waitingForKeyframe = true
                    if (!suppressErrorAck) {
                        onFrameAck(sessionId, frame.seq, 0.0, true, false)
                    }
                    return
                }
                queueAccessUnit(codec, retryIndex, frame)
            } else {
                queueAccessUnit(codec, inIndex, frame)
            }

            val rendered = drainOutputBuffers(codec, firstTimeoutUs = if (frame.keyframe) 20_000L else 8_000L)
            if (!rendered) {
                consecutiveUnrenderedFrames += 1
                if (frame.keyframe) {
                    consecutiveUnrenderedKeyframes += 1
                }
                if ((frame.keyframe && consecutiveUnrenderedKeyframes >= 2) || consecutiveUnrenderedFrames >= 6) {
                    // Hardware VPU accepted 2 consecutive IDRs or 6 consecutive frames with 0 output buffers: force clean codec rebuild!
                    consecutiveUnrenderedKeyframes = 0
                    consecutiveUnrenderedFrames = 0
                    releaseCodecInternal()
                    waitingForKeyframe = true
                    lastDecodedH264Seq = -1L
                    if (!suppressErrorAck) {
                        onFrameAck(sessionId, frame.seq, 0.0, true, false)
                    }
                    return
                }
                scheduleDeferredOutputDrain(sessionId, codec, frame.width, frame.height, frame.codec)
            } else {
                consecutiveUnrenderedKeyframes = 0
                consecutiveUnrenderedFrames = 0
            }
            waitingForKeyframe = false
            lastDecodedH264Seq = frame.seq
            if (frame.keyframe) {
                lastGoodKeyframe = frame
                if (isHevc) {
                    lastGoodHevcCsd0 = csd0
                } else {
                    lastGoodSps = csd0
                    lastGoodPps = csd1
                }
            }
            if (rendered) {
                if (hadJpegBitmap) {
                    hadJpegBitmap = false
                    onJpegFrame(null)
                }
                onVideoGeometry(frame.width, frame.height, frame.codec)
            }
            val decodeMs = (SystemClock.elapsedRealtimeNanos() - t0) / 1_000_000.0
            if (!isReplay) {
                onFrameAck(sessionId, frame.seq, decodeMs, false, rendered)
            }
        } catch (_: Throwable) {
            val hadCodecAlready = mediaCodec != null
            releaseCodecInternal()
            if (frame.keyframe && hasValidCsd) {
                pendingSurfaceKeyframe = frame
                pendingSurfaceKeyframeAcked = false
            }
            if (!hadCodecAlready) {
                // Configure failed on a stale/abandoned Surface (common after Android background -> foreground):
                // drop the broken Surface reference and trigger a fresh TextureView Surface rebind immediately!
                surface = null
                onSurfaceBroken()
            }
            waitingForKeyframe = true
            lastDecodedH264Seq = -1L
            if (!suppressErrorAck) {
                onFrameAck(sessionId, frame.seq, 0.0, true, false)
            }
        }
    }

    private fun queueAccessUnit(codec: MediaCodec, inputIndex: Int, frame: RemoteDesktopMediaFrame) {
        val inputBuffer = codec.getInputBuffer(inputIndex) ?: throw IllegalStateException("missing_input_buffer")
        inputBuffer.clear()
        inputBuffer.put(frame.data)
        val flags = if (frame.keyframe) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
        codec.queueInputBuffer(inputIndex, 0, frame.data.size, frame.timestampMs * 1_000L, flags)
    }

    private fun scheduleDeferredOutputDrain(
        sessionId: String,
        expectedCodec: MediaCodec,
        width: Int,
        height: Int,
        codecName: String = "h264",
        attempt: Int = 1,
    ) {
        if (closed.get() || attempt > 3) return
        runCatching {
            executor.schedule(
                {
                    if (closed.get() || activeSessionId != sessionId || mediaCodec !== expectedCodec) return@schedule
                    val drained = runCatching { drainOutputBuffers(expectedCodec, firstTimeoutUs = 8_000L) }.getOrDefault(false)
                    if (drained) {
                        consecutiveUnrenderedKeyframes = 0
                        consecutiveUnrenderedFrames = 0
                        if (hadJpegBitmap) {
                            hadJpegBitmap = false
                            onJpegFrame(null)
                        }
                        onVideoGeometry(width, height, codecName)
                    } else if (attempt < 3) {
                        scheduleDeferredOutputDrain(sessionId, expectedCodec, width, height, codecName, attempt + 1)
                    }
                },
                15L,
                java.util.concurrent.TimeUnit.MILLISECONDS,
            )
        }
    }

    private fun drainOutputBuffers(codec: MediaCodec, firstTimeoutUs: Long = 8_000L): Boolean {
        var renderedAny = false
        while (true) {
            val timeoutUs = if (renderedAny) 0L else firstTimeoutUs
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
        mimeType: String,
        width: Int,
        height: Int,
        csd0: ByteArray,
        csd1: ByteArray?,
        targetSurface: Surface,
    ) {
        releaseCodecInternal()
        fun buildFormat(lowLatency: Boolean): MediaFormat =
            MediaFormat.createVideoFormat(mimeType, width, height).apply {
                setByteBuffer("csd-0", ByteBuffer.wrap(csd0))
                if (csd1 != null) {
                    setByteBuffer("csd-1", ByteBuffer.wrap(csd1))
                }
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

        val codec = MediaCodec.createDecoderByType(mimeType)
        try {
            try {
                codec.configure(buildFormat(lowLatency = true), targetSurface, null, 0)
            } catch (_: Exception) {
                codec.reset()
                codec.configure(buildFormat(lowLatency = false), targetSurface, null, 0)
            }
            codec.start()
            mediaCodec = codec
            configuredMime = mimeType
            configuredWidth = width
            configuredHeight = height
            if (mimeType == MediaFormat.MIMETYPE_VIDEO_HEVC) {
                configuredHevcCsd0 = csd0.copyOf()
                configuredSps = null
                configuredPps = null
            } else {
                configuredSps = csd0.copyOf()
                configuredPps = csd1?.copyOf()
                configuredHevcCsd0 = null
            }
        } catch (err: Throwable) {
            runCatching { codec.release() }
            throw err
        }
    }

    private fun releaseCodecInternal() {
        val current = mediaCodec
        mediaCodec = null
        configuredMime = null
        configuredWidth = 0
        configuredHeight = 0
        configuredSps = null
        configuredPps = null
        configuredHevcCsd0 = null
        consecutiveUnrenderedKeyframes = 0
        consecutiveUnrenderedFrames = 0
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

// ── Low-Latency AudioTrack System Audio Player ──

internal class RemoteDesktopAudioPlayer {
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "orbis-remote-desktop-audio").apply { isDaemon = true }
    }
    private val closed = AtomicBoolean(false)
    private val enabled = AtomicBoolean(true)
    private val mutedForVoiceCapture = AtomicBoolean(false)
    private val queuedPackets = AtomicInteger(0)

    private var audioTrack: AudioTrack? = null
    private var configuredSampleRate = 0
    private var configuredChannels = 0

    fun setEnabled(nextEnabled: Boolean) {
        enabled.set(nextEnabled)
        if (!nextEnabled && !closed.get()) {
            runCatching {
                executor.execute { releaseTrackInternal() }
            }
        }
    }

    fun setMutedForVoiceCapture(muted: Boolean) {
        mutedForVoiceCapture.set(muted)
        if (!closed.get()) {
            runCatching {
                executor.execute {
                    audioTrack?.setVolume(if (muted) 0f else 1f)
                }
            }
        }
    }

    fun stop() {
        if (closed.get()) return
        runCatching {
            executor.execute { releaseTrackInternal() }
        }
    }

    fun submitPacket(packet: RemoteDesktopAudioPacket) {
        if (closed.get() || !enabled.get() || mutedForVoiceCapture.get()) return
        val pending = queuedPackets.incrementAndGet()
        // Cap audio jitter backlog at 6 packets (~120ms) so audio never drifts behind live video.
        if (pending > 6) {
            queuedPackets.decrementAndGet()
            return
        }
        try {
            executor.execute {
                try {
                    playInternal(packet)
                } finally {
                    queuedPackets.decrementAndGet()
                }
            }
        } catch (_: Exception) {
            queuedPackets.decrementAndGet()
        }
    }

    private fun playInternal(packet: RemoteDesktopAudioPacket) {
        if (closed.get() || !enabled.get()) return
        val pcm16 = runCatching { decodeAudioPacketPcm16(packet) }.getOrNull() ?: return
        if (pcm16.isEmpty()) return

        if (
            audioTrack == null ||
            configuredSampleRate != packet.sampleRate ||
            configuredChannels != packet.channels
        ) {
            if (!configureTrackInternal(packet.sampleRate, packet.channels)) return
        }
        val track = audioTrack ?: return
        if (track.playState != AudioTrack.PLAYSTATE_PLAYING) {
            runCatching { track.play() }
        }
        runCatching {
            track.write(pcm16, 0, pcm16.size, AudioTrack.WRITE_BLOCKING)
        }
    }

    private fun configureTrackInternal(sampleRate: Int, channels: Int): Boolean {
        releaseTrackInternal()
        val channelMask = if (channels == 2) AudioFormat.CHANNEL_OUT_STEREO else AudioFormat.CHANNEL_OUT_MONO
        val minBuf = AudioTrack.getMinBufferSize(sampleRate, channelMask, AudioFormat.ENCODING_PCM_16BIT)
        if (minBuf <= 0) return false
        val fortyMsBytes = (sampleRate / 25) * channels * 2
        val bufBytes = maxOf(minBuf, fortyMsBytes)

        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(sampleRate)
            .setChannelMask(channelMask)
            .build()

        return runCatching {
            val builder = AudioTrack.Builder()
                .setAudioAttributes(attrs)
                .setAudioFormat(format)
                .setBufferSizeInBytes(bufBytes)
                .setTransferMode(AudioTrack.MODE_STREAM)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
            }
            val track = builder.build()
            track.play()
            audioTrack = track
            configuredSampleRate = sampleRate
            configuredChannels = channels
            true
        }.getOrDefault(false)
    }

    private fun releaseTrackInternal() {
        val current = audioTrack
        audioTrack = null
        configuredSampleRate = 0
        configuredChannels = 0
        if (current != null) {
            runCatching { current.pause() }
            runCatching { current.flush() }
            runCatching { current.release() }
        }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        runCatching {
            executor.execute { releaseTrackInternal() }
        }
        executor.shutdown()
    }
}

// ── Low-Latency 48kHz Mono IMA ADPCM Uplink Microphone Capturer ("电脑麦克风") ──

internal interface RemoteDesktopMicBackend {
    fun start(
        onOrbaPacket: (ByteArray) -> Unit,
        onLevelChanged: (Float) -> Unit,
        onError: (String) -> Unit,
    ): Boolean
    fun setPausedForDictation(paused: Boolean)
    fun stop()
    fun close()
}

internal class RemoteDesktopMicCapturer : RemoteDesktopMicBackend {
    private val lock = Any()
    private val closed = AtomicBoolean(false)
    private val desiredEnabled = AtomicBoolean(false)
    private val pausedForDictation = AtomicBoolean(false)
    private val generation = AtomicInteger(0)

    private var workerThread: Thread? = null
    private var packetCallback: ((ByteArray) -> Unit)? = null
    private var levelCallback: ((Float) -> Unit)? = null
    private var errorCallback: ((String) -> Unit)? = null

    override fun start(
        onOrbaPacket: (ByteArray) -> Unit,
        onLevelChanged: (Float) -> Unit,
        onError: (String) -> Unit,
    ): Boolean {
        if (closed.get()) return false
        synchronized(lock) {
            packetCallback = onOrbaPacket
            levelCallback = onLevelChanged
            errorCallback = onError
            desiredEnabled.set(true)
            if (pausedForDictation.get()) {
                return true
            }
            return launchWorkerLocked()
        }
    }

    override fun setPausedForDictation(paused: Boolean) {
        if (closed.get()) return
        val prev = pausedForDictation.getAndSet(paused)
        if (prev == paused) return
        synchronized(lock) {
            if (paused) {
                stopWorkerLocked()
                levelCallback?.invoke(0f)
            } else if (desiredEnabled.get()) {
                launchWorkerLocked()
            }
        }
    }

    override fun stop() {
        synchronized(lock) {
            desiredEnabled.set(false)
            stopWorkerLocked()
            levelCallback?.invoke(0f)
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        stop()
        synchronized(lock) {
            packetCallback = null
            levelCallback = null
            errorCallback = null
        }
    }

    private fun stopWorkerLocked() {
        generation.incrementAndGet()
        val prev = workerThread
        workerThread = null
        prev?.interrupt()
    }

    @SuppressLint("MissingPermission")
    private fun openBestAudioRecord(): Pair<AudioRecord, Int>? {
        val candidateRates = intArrayOf(48_000, 24_000, 16_000)
        val candidateSources = intArrayOf(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            MediaRecorder.AudioSource.MIC,
        )
        for (source in candidateSources) {
            for (rate in candidateRates) {
                val minBuf = AudioRecord.getMinBufferSize(
                    rate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                )
                if (minBuf <= 0) continue
                val frameBytes = (rate / 50) * 2 // 20ms mono PCM16
                val bufBytes = maxOf(minBuf * 2, frameBytes * 4)
                val rec = runCatching {
                    AudioRecord(
                        source,
                        rate,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        bufBytes,
                    )
                }.getOrNull() ?: continue
                if (rec.state == AudioRecord.STATE_INITIALIZED) {
                    return rec to rate
                }
                runCatching { rec.release() }
            }
        }
        return null
    }

    private fun launchWorkerLocked(): Boolean {
        stopWorkerLocked()
        val opened = openBestAudioRecord() ?: return false
        val (record, sampleRate) = opened
        val activeGen = generation.incrementAndGet()
        val onPacket = packetCallback
        val onLevel = levelCallback
        val onErr = errorCallback

        val started = runCatching {
            record.startRecording()
            record.recordingState == AudioRecord.RECORDSTATE_RECORDING
        }.getOrDefault(false)
        if (!started) {
            runCatching { record.release() }
            return false
        }

        val thread = Thread(
            {
                runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
                val sessionId = record.audioSessionId
                val aec = runCatching {
                    if (AcousticEchoCanceler.isAvailable()) {
                        AcousticEchoCanceler.create(sessionId)?.apply { enabled = true }
                    } else null
                }.getOrNull()
                val ns = runCatching {
                    if (NoiseSuppressor.isAvailable()) {
                        NoiseSuppressor.create(sessionId)?.apply { enabled = true }
                    } else null
                }.getOrNull()
                val agc = runCatching {
                    if (AutomaticGainControl.isAvailable()) {
                        AutomaticGainControl.create(sessionId)?.apply { enabled = true }
                    } else null
                }.getOrNull()

                val frameSamples = sampleRate / 50 // exact 20ms (960 @ 48kHz, 480 @ 24kHz, 320 @ 16kHz)
                val pcmBuf = ShortArray(frameSamples)
                val adpcmState = ImaAdpcmMonoState()
                var seq = 0
                val t0Ns = System.nanoTime()
                var lastLevelNotifyNs = 0L
                var lastReportedLevel = 0f

                try {
                    while (!closed.get() && desiredEnabled.get() && !pausedForDictation.get() && generation.get() == activeGen) {
                        var filled = 0
                        var readFailed = false
                        while (filled < frameSamples) {
                            if (generation.get() != activeGen || Thread.currentThread().isInterrupted) {
                                readFailed = true
                                break
                            }
                            val n = record.read(pcmBuf, filled, frameSamples - filled)
                            if (n <= 0) {
                                readFailed = true
                                break
                            }
                            filled += n
                        }
                        if (readFailed) break

                        var peakAbs = 0
                        for (i in 0 until frameSamples) {
                            val s = abs(pcmBuf[i].toInt())
                            if (s > peakAbs) peakAbs = s
                        }
                        val nowNs = System.nanoTime()
                        if (nowNs - lastLevelNotifyNs >= 65_000_000L) {
                            val norm = (peakAbs / 18_000f).coerceIn(0f, 1f)
                            if (abs(norm - lastReportedLevel) >= 0.025f || (norm == 0f && lastReportedLevel != 0f)) {
                                lastReportedLevel = norm
                                lastLevelNotifyNs = nowNs
                                onLevel?.invoke(norm)
                            }
                        }

                        val adpcmBytes = encodeImaAdpcmMonoPayload(pcmBuf, frameSamples, adpcmState)
                        val elapsedMs = ((nowNs - t0Ns) / 1_000_000L).coerceAtLeast(0L)
                        val orbaBytes = encodeRemoteDesktopAudioPacket(
                            RemoteDesktopAudioPacket(
                                codec = "adpcm_ima",
                                channels = 1,
                                sampleRate = sampleRate,
                                sampleFrames = frameSamples,
                                seq = seq and 0xFFFF,
                                timestampMs = elapsedMs,
                                data = adpcmBytes,
                            ),
                        )
                        seq = (seq + 1) and 0xFFFF
                        onPacket?.invoke(orbaBytes)
                    }
                } catch (_: InterruptedException) {
                    // Normal shutdown
                } catch (e: Throwable) {
                    if (!closed.get() && desiredEnabled.get() && generation.get() == activeGen) {
                        onErr?.invoke(e.message ?: "mic_capture_failed")
                    }
                } finally {
                    runCatching { aec?.release() }
                    runCatching { ns?.release() }
                    runCatching { agc?.release() }
                    runCatching { record.stop() }
                    runCatching { record.release() }
                }
            },
            "orbis-remote-desktop-mic",
        ).apply {
            isDaemon = true
        }
        workerThread = thread
        thread.start()
        return true
    }
}

// ── Viewport Geometry, Coordinate Mapping & Input Assembly ──

internal enum class StageSingleFingerAxis {
    Undecided,
    Horizontal,
    Vertical,
}

internal fun resolveStageSingleFingerAxis(
    current: StageSingleFingerAxis,
    totalDxPx: Float,
    totalDyPx: Float,
    lockSlopPx: Float,
): StageSingleFingerAxis {
    if (current != StageSingleFingerAxis.Undecided) return current
    val dx = if (totalDxPx.isFinite()) totalDxPx else 0f
    val dy = if (totalDyPx.isFinite()) totalDyPx else 0f
    if (hypot(dx, dy) < lockSlopPx.coerceAtLeast(1f)) return StageSingleFingerAxis.Undecided
    return if (abs(dx) >= abs(dy) * 1.12f) StageSingleFingerAxis.Horizontal else StageSingleFingerAxis.Vertical
}

internal fun computeStageLogicalSizeDp(stage: RemoteDesktopStageStateUi?): Pair<Float, Float>? {
    if (stage == null || stage.mode != RemoteDesktopStageMode.Stage || stage.backend == RemoteDesktopStageBackend.Desktop) {
        return null
    }
    val area = stage.shownArea ?: return null
    if (!area.width.isFinite() || !area.height.isFinite() || area.width <= 0.0 || area.height <= 0.0) {
        return null
    }
    return if (stage.backend == RemoteDesktopStageBackend.WinIddVirtualDisplay) {
        val dpiScale = ((stage.dpiScalePercent ?: 200).coerceAtLeast(100) / 100.0).coerceAtLeast(1.0)
        (area.width / dpiScale).toFloat() to (area.height / dpiScale).toFloat()
    } else {
        area.width.toFloat() to area.height.toFloat()
    }
}

internal data class StageHorizontalPanStep(
    val nextPanX: Float,
    val nextPanY: Float,
    val cameraConsumedDx: Float,
    val innerScrollDx: Float,
)

internal fun stepStageHorizontalPanAndScroll(
    deltaX: Float,
    panX: Float,
    panY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    scale: Float,
): StageHorizontalPanStep {
    val dx = if (deltaX.isFinite()) deltaX else 0f
    val baseX = if (panX.isFinite()) panX else 0f
    val baseY = if (panY.isFinite()) panY else 0f
    val clamped = clampDesktopPan(baseX + dx, baseY, viewportWidth, viewportHeight, fitRect, scale)
    val consumed = clamped.first - baseX
    val rem = dx - consumed
    return StageHorizontalPanStep(
        nextPanX = clamped.first,
        nextPanY = clamped.second,
        cameraConsumedDx = consumed,
        innerScrollDx = if (abs(rem) > 0.01f) rem else 0f,
    )
}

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
    stageMode: Boolean = false,
    stageState: RemoteDesktopStageStateUi? = null,
    viewportDensity: Float = 1f,
): DesktopFitRect {
    val vw = viewportWidth.coerceAtLeast(1f)
    val vh = viewportHeight.coerceAtLeast(1f)
    val cw = contentWidth.coerceAtLeast(1).toFloat()
    val ch = contentHeight.coerceAtLeast(1).toFloat()
    val viewAspect = vw / vh
    val contentAspect = cw / ch
    val fitBoth = if (contentAspect >= viewAspect) {
        val w = vw
        val h = (vw / contentAspect).coerceAtLeast(1f)
        DesktopFitRect(left = 0f, top = (vh - h) / 2f, width = w, height = h)
    } else {
        val h = vh
        val w = (vh * contentAspect).coerceAtLeast(1f)
        DesktopFitRect(left = (vw - w) / 2f, top = 0f, width = w, height = h)
    }

    @Suppress("UNUSED_PARAMETER")
    val unusedStageFlags = stageMode to (stageState to viewportDensity)
    return fitBoth
}

internal data class StageWideViewportIndicator(
    val minZoom: Float,
    val startFraction: Float,
    val endFraction: Float,
    val isOverview: Boolean,
)

internal fun computeMinDesktopZoom(
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
): Float {
    val vw = if (viewportWidth.isFinite()) viewportWidth.coerceAtLeast(1f) else 1f
    val vh = if (viewportHeight.isFinite()) viewportHeight.coerceAtLeast(1f) else 1f
    val fw = if (fitRect.width.isFinite()) fitRect.width.coerceAtLeast(1f) else vw
    val fh = if (fitRect.height.isFinite()) fitRect.height.coerceAtLeast(1f) else vh
    if (fw <= vw + 1f && fh <= vh + 1f) return 1.0f
    return minOf(1.0f, vw / fw, vh / fh).coerceIn(0.25f, 1.0f)
}

internal fun clampDesktopZoom(scale: Float, minScale: Float = 1.0f): Float {
    val floor = if (minScale.isFinite()) minScale.coerceIn(0.25f, 1.0f) else 1.0f
    if (!scale.isFinite()) return 1.0f
    return scale.coerceIn(floor, 5.0f)
}

internal fun snapDesktopZoomAfterPinch(
    scale: Float,
    minScale: Float,
): Float {
    val floor = if (minScale.isFinite()) minScale.coerceIn(0.25f, 1.0f) else 1.0f
    val clamped = clampDesktopZoom(scale, floor)
    if (floor < 0.96f && clamped <= floor + 0.03f) {
        return floor
    }
    if (clamped in 0.94f..1.05f) {
        return 1.0f
    }
    return clamped
}

internal fun computeStageWideViewportIndicator(
    stageMode: Boolean,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    scale: Float,
    panX: Float,
): StageWideViewportIndicator? {
    val vw = if (viewportWidth.isFinite()) viewportWidth.coerceAtLeast(1f) else 1f
    val vh = if (viewportHeight.isFinite()) viewportHeight.coerceAtLeast(1f) else 1f
    if (!stageMode || !fitRect.width.isFinite() || fitRect.width <= vw + 12f) {
        return null
    }
    val minZoom = computeMinDesktopZoom(vw, vh, fitRect)
    if (minZoom >= 0.975f) return null
    val s = clampDesktopZoom(scale, minZoom)
    val scaledWidth = (fitRect.width * s).coerceAtLeast(1f)
    val isOverview = s <= minZoom + 0.035f || scaledWidth <= vw + 1.5f
    if (isOverview) {
        return StageWideViewportIndicator(
            minZoom = minZoom,
            startFraction = 0f,
            endFraction = 1f,
            isOverview = true,
        )
    }
    val safePanX = clampDesktopPan(panX, 0f, vw, vh, fitRect, s).first
    val visibleFrac = (vw / scaledWidth).coerceIn(0.08f, 1f)
    val rawStart = (((scaledWidth - vw) * 0.5f) - safePanX) / scaledWidth
    val startFrac = rawStart.coerceIn(0f, (1f - visibleFrac).coerceAtLeast(0f))
    val endFrac = (startFrac + visibleFrac).coerceIn(startFrac, 1f)
    return StageWideViewportIndicator(
        minZoom = minZoom,
        startFraction = startFrac,
        endFraction = endFrac,
        isOverview = false,
    )
}

internal fun clampDesktopPan(
    panX: Float,
    panY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    scale: Float,
): Pair<Float, Float> {
    val vw = if (viewportWidth.isFinite()) viewportWidth.coerceAtLeast(1f) else 1f
    val vh = if (viewportHeight.isFinite()) viewportHeight.coerceAtLeast(1f) else 1f
    val minZoom = computeMinDesktopZoom(vw, vh, fitRect)
    val s = clampDesktopZoom(scale, minZoom)
    val maxX = maxOf((fitRect.width * s - vw) / 2f, fitRect.width * (s - 1f) / 2f).coerceAtLeast(0f)
    val maxY = maxOf((fitRect.height * s - vh) / 2f, fitRect.height * (s - 1f) / 2f).coerceAtLeast(0f)
    if (s <= 1.001f && maxX <= 0.5f && maxY <= 0.5f) return 0f to 0f
    val safePanX = if (panX.isFinite()) panX else 0f
    val safePanY = if (panY.isFinite()) panY else 0f
    return safePanX.coerceIn(-maxX, maxX) to safePanY.coerceIn(-maxY, maxY)
}

internal fun stepDesktopPinchZoomPan(
    prevScale: Float,
    prevPanX: Float,
    prevPanY: Float,
    zoomChange: Float,
    panChangeX: Float,
    panChangeY: Float,
    centroidX: Float,
    centroidY: Float,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
): Triple<Float, Float, Float> {
    val vw = if (viewportWidth.isFinite()) viewportWidth.coerceAtLeast(1f) else 1f
    val vh = if (viewportHeight.isFinite()) viewportHeight.coerceAtLeast(1f) else 1f
    val minZoom = computeMinDesktopZoom(vw, vh, fitRect)
    val baseScale = clampDesktopZoom(prevScale, minZoom)
    val safeZoom = if (zoomChange.isFinite() && zoomChange > 0f) zoomChange else 1f
    val nextScale = clampDesktopZoom(baseScale * safeZoom, minZoom)
    val ratio = nextScale / baseScale.coerceAtLeast(0.1f)
    val cx = vw / 2f
    val cy = vh / 2f
    val ax = if (centroidX.isFinite()) centroidX else cx
    val ay = if (centroidY.isFinite()) centroidY else cy
    val basePanX = if (prevPanX.isFinite()) prevPanX else 0f
    val basePanY = if (prevPanY.isFinite()) prevPanY else 0f
    val dx = if (panChangeX.isFinite()) panChangeX else 0f
    val dy = if (panChangeY.isFinite()) panChangeY else 0f
    val rawPanX = (basePanX - (ax - cx)) * ratio + (ax - cx) + dx
    val rawPanY = (basePanY - (ay - cy)) * ratio + (ay - cy) + dy
    val clamped = clampDesktopPan(rawPanX, rawPanY, vw, vh, fitRect, nextScale)
    return Triple(nextScale, clamped.first, clamped.second)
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
    val minZoom = computeMinDesktopZoom(viewportWidth, viewportHeight, fitRect)
    val s = clampDesktopZoom(scale, minZoom)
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
    val minZoom = computeMinDesktopZoom(viewportWidth, viewportHeight, fitRect)
    val s = clampDesktopZoom(scale, minZoom)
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
    val vw = viewportWidth.coerceAtLeast(1f)
    val vh = viewportHeight.coerceAtLeast(1f)
    val minZoom = computeMinDesktopZoom(vw, vh, fitRect)
    val s = clampDesktopZoom(scale, minZoom)
    if (s <= 1.001f && fitRect.width * s <= vw + 1f && fitRect.height * s <= vh + 1f) return 0f to 0f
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
    val vw = viewportWidth.coerceAtLeast(1f)
    val vh = viewportHeight.coerceAtLeast(1f)
    val minZoom = computeMinDesktopZoom(vw, vh, fitRect)
    val s = clampDesktopZoom(scale, minZoom)
    if (s <= 1.02f && fitRect.width * s <= vw + 2f && fitRect.height * s <= vh + 2f) {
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
    val s = clampDesktopZoom(scale, 0.25f)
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
    return buildList {
        add(RemoteDesktopShortcutItem("copy", RemoteDesktopShortcutCategory.Edit, "复制", "${pLabel}C", "c", listOf(primary)))
        add(RemoteDesktopShortcutItem("paste", RemoteDesktopShortcutCategory.Edit, "粘贴", "${pLabel}V", "v", listOf(primary)))
        add(RemoteDesktopShortcutItem("undo", RemoteDesktopShortcutCategory.Edit, "撤销", "${pLabel}Z", "z", listOf(primary)))
        add(RemoteDesktopShortcutItem("save", RemoteDesktopShortcutCategory.Edit, "保存", "${pLabel}S", "s", listOf(primary)))

        if (isMacHost) {
            add(RemoteDesktopShortcutItem("switch_window", RemoteDesktopShortcutCategory.System, "切窗口", "⌘Tab", "Tab", listOf(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopShortcutItem("terminal_sigint", RemoteDesktopShortcutCategory.DevWeb, "终端中断", "⌃C", "c", listOf(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopShortcutItem("force_quit", RemoteDesktopShortcutCategory.System, "强制退出", "⌥⌘Esc", "Escape", listOf(RemoteDesktopModifier.Meta, RemoteDesktopModifier.Alt)))
            add(RemoteDesktopShortcutItem("close_window", RemoteDesktopShortcutCategory.System, "退出应用", "⌘Q", "q", listOf(RemoteDesktopModifier.Meta)))
        } else {
            add(RemoteDesktopShortcutItem("switch_window", RemoteDesktopShortcutCategory.System, "切窗口", "Alt+Tab", "Tab", listOf(RemoteDesktopModifier.Alt)))
            add(RemoteDesktopShortcutItem("terminal_sigint", RemoteDesktopShortcutCategory.DevWeb, "终端中断", "Ctrl+C", "c", listOf(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopShortcutItem("task_manager", RemoteDesktopShortcutCategory.System, "任务管理", "Ctrl+Shift+Esc", "Escape", listOf(RemoteDesktopModifier.Ctrl, RemoteDesktopModifier.Shift)))
            add(RemoteDesktopShortcutItem("close_window", RemoteDesktopShortcutCategory.System, "关闭窗口", "Alt+F4", "F4", listOf(RemoteDesktopModifier.Alt)))
        }
    }
}

internal enum class RemoteDesktopPcKeyRole {
    Character,
    Peripheral,
    Spacer,
}

internal enum class RemoteDesktopPcKeyIcon {
    Shift,
    Backspace,
    Enter,
    ArrowLeft,
    ArrowDown,
    ArrowUp,
    ArrowRight,
}

internal sealed interface RemoteDesktopPcKeyAction {
    data class SendKey(val wireKey: String) : RemoteDesktopPcKeyAction
    data class Modifier(val modifier: RemoteDesktopModifier) : RemoteDesktopPcKeyAction
    data object ToggleSymbols : RemoteDesktopPcKeyAction
    data object Spacer : RemoteDesktopPcKeyAction
}

internal data class RemoteDesktopPcKeySpec(
    val id: String,
    val label: String,
    val shiftLabel: String? = null,
    val weight: Float = 1f,
    val repeatable: Boolean = false,
    val role: RemoteDesktopPcKeyRole = RemoteDesktopPcKeyRole.Character,
    val icon: RemoteDesktopPcKeyIcon? = null,
    val action: RemoteDesktopPcKeyAction,
    val spokenZh: String? = null,
)

internal fun remoteDesktopPcFunctionStripKeys(isMacHost: Boolean): List<RemoteDesktopPcKeySpec> = buildList {
    add(RemoteDesktopPcKeySpec("esc", "Esc", role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("Escape")))
    add(RemoteDesktopPcKeySpec("tab", "Tab", role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("Tab")))
    add(RemoteDesktopPcKeySpec("del", "Del", repeatable = true, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("Delete"), spokenZh = "向前删除"))
    add(RemoteDesktopPcKeySpec("arr_left", "←", repeatable = true, role = RemoteDesktopPcKeyRole.Peripheral, icon = RemoteDesktopPcKeyIcon.ArrowLeft, action = RemoteDesktopPcKeyAction.SendKey("ArrowLeft"), spokenZh = "左方向键"))
    add(RemoteDesktopPcKeySpec("arr_down", "↓", repeatable = true, role = RemoteDesktopPcKeyRole.Peripheral, icon = RemoteDesktopPcKeyIcon.ArrowDown, action = RemoteDesktopPcKeyAction.SendKey("ArrowDown"), spokenZh = "下方向键"))
    add(RemoteDesktopPcKeySpec("arr_up", "↑", repeatable = true, role = RemoteDesktopPcKeyRole.Peripheral, icon = RemoteDesktopPcKeyIcon.ArrowUp, action = RemoteDesktopPcKeyAction.SendKey("ArrowUp"), spokenZh = "上方向键"))
    add(RemoteDesktopPcKeySpec("arr_right", "→", repeatable = true, role = RemoteDesktopPcKeyRole.Peripheral, icon = RemoteDesktopPcKeyIcon.ArrowRight, action = RemoteDesktopPcKeyAction.SendKey("ArrowRight"), spokenZh = "右方向键"))
    add(RemoteDesktopPcKeySpec("home", "Home", role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("Home")))
    add(RemoteDesktopPcKeySpec("end", "End", role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("End")))
    add(RemoteDesktopPcKeySpec("pgup", "PgUp", repeatable = true, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("PageUp")))
    add(RemoteDesktopPcKeySpec("pgdn", "PgDn", repeatable = true, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("PageDown")))
    if (!isMacHost) {
        add(RemoteDesktopPcKeySpec("ins", "Ins", role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("Insert")))
        add(RemoteDesktopPcKeySpec("prtsc", "PrtSc", role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("PrintScreen")))
    }
    for (f in 1..12) {
        add(RemoteDesktopPcKeySpec("f$f", "F$f", role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.SendKey("F$f")))
    }
}

internal fun remoteDesktopPcSymbolShiftLabel(sym: String): String? = when (sym) {
    "`" -> "~"
    "-" -> "_"
    "=" -> "+"
    "[" -> "{"
    "]" -> "}"
    "\\" -> "|"
    ";" -> ":"
    "'" -> "\""
    "," -> "<"
    "." -> ">"
    "/" -> "?"
    else -> null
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
            add(RemoteDesktopPcKeySpec("d_$d", d, shiftLabel = s, role = RemoteDesktopPcKeyRole.Character, action = RemoteDesktopPcKeyAction.SendKey(d)))
        }
    }

    val row2 = if (!symbolLayer) {
        "qwertyuiop".map { ch ->
            val s = ch.toString()
            RemoteDesktopPcKeySpec("k_$s", s, shiftLabel = s.uppercase(), role = RemoteDesktopPcKeyRole.Character, action = RemoteDesktopPcKeyAction.SendKey(s))
        }
    } else {
        listOf("`", "~", "-", "_", "=", "+", "[", "]", "{", "}").mapIndexed { idx, sym ->
            RemoteDesktopPcKeySpec(
                "sym2_$idx",
                sym,
                shiftLabel = remoteDesktopPcSymbolShiftLabel(sym),
                role = RemoteDesktopPcKeyRole.Character,
                action = RemoteDesktopPcKeyAction.SendKey(sym),
            )
        }
    }

    val row3 = buildList {
        add(RemoteDesktopPcKeySpec("pad3_l", "", weight = 0.5f, role = RemoteDesktopPcKeyRole.Spacer, action = RemoteDesktopPcKeyAction.Spacer))
        if (!symbolLayer) {
            "asdfghjkl".forEach { ch ->
                val s = ch.toString()
                add(RemoteDesktopPcKeySpec("k_$s", s, shiftLabel = s.uppercase(), role = RemoteDesktopPcKeyRole.Character, action = RemoteDesktopPcKeyAction.SendKey(s)))
            }
        } else {
            listOf("\\", "|", ";", ":", "'", "\"", "<", ">", "/").forEachIndexed { idx, sym ->
                add(
                    RemoteDesktopPcKeySpec(
                        "sym3_$idx",
                        sym,
                        shiftLabel = remoteDesktopPcSymbolShiftLabel(sym),
                        role = RemoteDesktopPcKeyRole.Character,
                        action = RemoteDesktopPcKeyAction.SendKey(sym),
                    ),
                )
            }
        }
        add(RemoteDesktopPcKeySpec("pad3_r", "", weight = 0.5f, role = RemoteDesktopPcKeyRole.Spacer, action = RemoteDesktopPcKeyAction.Spacer))
    }

    val row4 = buildList {
        add(RemoteDesktopPcKeySpec("mod_shift", "Shift", weight = 1.5f, role = RemoteDesktopPcKeyRole.Peripheral, icon = RemoteDesktopPcKeyIcon.Shift, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Shift), spokenZh = "Shift"))
        if (!symbolLayer) {
            "zxcvbnm".forEach { ch ->
                val s = ch.toString()
                add(RemoteDesktopPcKeySpec("k_$s", s, shiftLabel = s.uppercase(), role = RemoteDesktopPcKeyRole.Character, action = RemoteDesktopPcKeyAction.SendKey(s)))
            }
        } else {
            listOf(",", ".", "?", "!", "@", "#", "$").forEachIndexed { idx, sym ->
                add(
                    RemoteDesktopPcKeySpec(
                        "sym4_$idx",
                        sym,
                        shiftLabel = remoteDesktopPcSymbolShiftLabel(sym),
                        role = RemoteDesktopPcKeyRole.Character,
                        action = RemoteDesktopPcKeyAction.SendKey(sym),
                    ),
                )
            }
        }
        add(RemoteDesktopPcKeySpec("bksp", "Backspace", weight = 1.5f, repeatable = true, role = RemoteDesktopPcKeyRole.Peripheral, icon = RemoteDesktopPcKeyIcon.Backspace, action = RemoteDesktopPcKeyAction.SendKey("Backspace"), spokenZh = "退格"))
    }

    val row5 = buildList {
        add(RemoteDesktopPcKeySpec("toggle_sym", if (symbolLayer) "ABC" else "#+=", weight = 1.15f, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.ToggleSymbols, spokenZh = "符号"))
        if (isMacHost) {
            add(RemoteDesktopPcKeySpec("mod_ctrl", "Ctrl", weight = 1.15f, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopPcKeySpec("mod_alt", "Opt", weight = 1.10f, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Alt)))
            add(RemoteDesktopPcKeySpec("mod_meta", "Cmd", weight = 1.15f, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Meta)))
        } else {
            add(RemoteDesktopPcKeySpec("mod_ctrl", "Ctrl", weight = 1.15f, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Ctrl)))
            add(RemoteDesktopPcKeySpec("mod_meta", "Win", weight = 1.10f, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Meta)))
            add(RemoteDesktopPcKeySpec("mod_alt", "Alt", weight = 1.15f, role = RemoteDesktopPcKeyRole.Peripheral, action = RemoteDesktopPcKeyAction.Modifier(RemoteDesktopModifier.Alt)))
        }
        add(RemoteDesktopPcKeySpec("space", "", weight = 3.95f, role = RemoteDesktopPcKeyRole.Character, action = RemoteDesktopPcKeyAction.SendKey("Space"), spokenZh = "空格"))
        add(RemoteDesktopPcKeySpec("enter", "Enter", weight = 1.50f, role = RemoteDesktopPcKeyRole.Peripheral, icon = RemoteDesktopPcKeyIcon.Enter, action = RemoteDesktopPcKeyAction.SendKey("Enter"), spokenZh = "Enter"))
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
    val selectedMaxDimension: Int? = null,
    val selectedMaxFps: Int? = null,
    val controlEnabled: Boolean = true,
    val userRequestedViewOnly: Boolean = false,
    val audioEnabled: Boolean = true,
    val micEnabled: Boolean = false,
    val micLevel: Float = 0f,
    val cameraEnabled: Boolean = false,
    val cameraFacing: String = "back",
    val clipboardSyncEnabled: Boolean = true,
    val lastAutoSyncedClipboardText: String? = null,
    val lastAutoSyncedClipboardSeq: Long = 0L,
    val dragLocked: Boolean = false,
    val mouseSwitchState: StageMouseSwitchState = StageMouseSwitchState(),
    val pointerMode: RemoteDesktopPointerMode = RemoteDesktopPointerMode.Trackpad,
    val stickyModifiers: Set<RemoteDesktopModifier> = emptySet(),
    val lockedModifiers: Set<RemoteDesktopModifier> = emptySet(),
    val udpMediaActive: Boolean = false,
    val udpPeerIsLan: Boolean = false,
    val videoWidth: Int = 0,
    val videoHeight: Int = 0,
    val fps: Int? = null,
    val rttMs: Int? = null,
    val activeCodec: String? = null,
    val surfaceEpoch: Int = 0,
    val endedReason: String? = null,
    val error: String? = null,
    val clipboardBusy: Boolean = false,
    val clipboardNotice: String? = null,
    val fileInputBusy: Boolean = false,
    val fileInputLabel: String? = null,
    val fileInputProgress: Float? = null,
    val stageNegotiated: Boolean = false,
    val stagePluginsNegotiated: Boolean = false,
    val stagePluginSurface: StagePluginSurfaceUi? = null,
    val stagePluginState: Map<String, StagePluginValueUi> = emptyMap(),
    val stagePluginRevision: Int = 0,
    val hevcNegotiated: Boolean = false,
    val momentumNegotiated: Boolean = false,
    val stageMode: RemoteDesktopStageMode = RemoteDesktopStageMode.Stage,
    val stageTargetWindowId: String? = null,
    val stageSwitchingTarget: StageSwitchingTargetUi? = null,
    val stageSwitchingOverlayVisible: Boolean = false,
    val stageLayoutSettling: Boolean = false,
    val stageLauncher: StageLauncherStateUi = StageLauncherStateUi(),
    val stageMenu: StageMenuStateUi = StageMenuStateUi(),
    val stagePrivacyCover: Boolean = false,
    val stageTextFocus: StageTextFocusUi = StageTextFocusUi(),
    val stageTapFocusSettlement: StageTapFocusSettlementUi? = null,
    val stageNotice: String? = null,
    val stageLauncherRequestedOpen: Boolean = false,
    val cachedActiveStageIconBase64: String? = null,
) {
    val isStageSupported: Boolean
        get() = stageNegotiated && (hostState == null || hostState.platform == "darwin" || hostState.platform == "win32")

    val isStageModeActive: Boolean
        get() = isStageSupported && stageMode == RemoteDesktopStageMode.Stage

    /**
     * Keeps device orientation free (`UNSPECIFIED`, seamless portrait & landscape) whenever
     * Stage ("原生模式") is the active or default desired mode — including during initial
     * connection/feature negotiation so entering Remote Desktop never forces a 90° landscape spin.
     */
    val prefersStageOrientation: Boolean
        get() = stageMode == RemoteDesktopStageMode.Stage &&
            (hostState == null || hostState.platform == "darwin" || hostState.platform == "win32") &&
            (stageNegotiated || !streaming)

    val supportsNativeStageTouch: Boolean
        get() = isStageModeActive && (
            hostState?.stage?.nativeTouch == true ||
                hostState?.stage?.backend == RemoteDesktopStageBackend.WinIddVirtualDisplay
            )

    val supportsStageSnapSplit: Boolean
        get() = isStageModeActive && (
            hostState?.platform == "win32" ||
                hostState?.stage?.backend == RemoteDesktopStageBackend.WinIddVirtualDisplay
            )

    val hasStageSecondaryWindow: Boolean
        get() = !hostState?.stage?.secondaryWindowId.isNullOrBlank()

    val activeStageDisplayTitle: String?
        get() {
            val primary = activeStageAppName ?: return null
            val secName = hostState?.stage?.secondaryAppName?.takeIf { it.isNotBlank() }
                ?: hostState?.stage?.secondaryWindowId?.let { wid ->
                    stageLauncher.windows.firstOrNull { it.windowId == wid }?.appName?.takeIf { it.isNotBlank() }
                }
            return if (secName != null) "$primary + $secName" else primary
        }

    val activeStageWindowId: String?
        get() = hostState?.stage?.activeWindowId ?: stageTargetWindowId

    val activeStageAppName: String?
        get() = stageSwitchingTarget?.appName?.takeIf { it.isNotBlank() }
            ?: hostState?.stage?.activeAppName?.takeIf { it.isNotBlank() }
            ?: activeStageWindowId?.let { wid -> stageLauncher.windows.firstOrNull { it.windowId == wid }?.appName }

    val activeStageBundleId: String?
        get() = stageSwitchingTarget?.bundleId?.takeIf { it.isNotBlank() }
            ?: hostState?.stage?.activeBundleId?.takeIf { it.isNotBlank() }
            ?: activeStageWindowId?.let { wid -> stageLauncher.windows.firstOrNull { it.windowId == wid }?.bundleId }

    val activeStageAppId: String?
        get() = stageSwitchingTarget?.appId?.takeIf { it.isNotBlank() }
            ?: activeStageBundleId
            ?: activeStageAppName

    val activeStageDocumentPath: String?
        get() = hostState?.stage?.activeDocumentPath?.trim()?.takeIf { it.isNotEmpty() }

    val activeStageIconBase64: String?
        get() {
            val switching = stageSwitchingTarget
            if (switching != null) {
                switching.iconPngBase64?.takeIf { it.isNotBlank() }?.let { return it }
                val targetWid = switching.windowId?.takeIf { it.isNotBlank() }
                if (targetWid != null) {
                    stageLauncher.windows.firstOrNull { it.windowId == targetWid }
                        ?.iconPngBase64?.takeIf { it.isNotBlank() }?.let { return it }
                }
                val targetApp = switching.appId?.takeIf { it.isNotBlank() }
                    ?: switching.bundleId?.takeIf { it.isNotBlank() }
                if (targetApp != null) {
                    stageLauncher.apps.firstOrNull { it.appId == targetApp || it.bundleId == targetApp }
                        ?.iconPngBase64?.takeIf { it.isNotBlank() }?.let { return it }
                }
                return cachedActiveStageIconBase64?.takeIf { it.isNotBlank() }
            }
            val wid = activeStageWindowId
            if (wid != null) {
                stageLauncher.windows.firstOrNull { it.windowId == wid }
                    ?.iconPngBase64?.takeIf { it.isNotBlank() }?.let { return it }
            }
            val bundle = activeStageBundleId
            if (bundle != null) {
                stageLauncher.apps.firstOrNull { it.bundleId == bundle || it.appId == bundle }
                    ?.iconPngBase64?.takeIf { it.isNotBlank() }?.let { return it }
            }
            return cachedActiveStageIconBase64?.takeIf { it.isNotBlank() }
        }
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
            "hevc" -> "HEVC"
            "jpeg" -> "JPEG"
            "h264" -> "H.264"
            else -> "H.264"
        }

    val isUdpTransport: Boolean
        get() = udpMediaActive || hostState?.transportMode == "udp_p2p"

    val isMicSupported: Boolean
        get() = hostState?.micSupported == true

    val micDeviceName: String?
        get() = hostState?.micDeviceName?.takeIf { it.isNotBlank() }

    val isCameraSupported: Boolean
        get() = hostState?.cameraSupported != false

    val cameraDeviceName: String?
        get() = hostState?.cameraDeviceName?.takeIf { it.isNotBlank() }

    val desktopNotificationsEnabled: Boolean
        get() = hostState?.policy?.forwardNotifications ?: true
}

internal fun parseHostDesktopNotificationMessage(obj: JsonObject): HostDesktopNotificationEvent? {
    fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    val type = obj.str("type") ?: "host.desktop.notification"
    if (type != "host.desktop.notification") return null
    val notificationId = obj.str("notificationId")
        ?.trim()
        ?.takeIf { it.isNotEmpty() && it.length <= 256 }
        ?: return null
    val title = obj.str("title")?.take(512).orEmpty()
    val subtitle = obj.str("subtitle")?.take(512)?.takeIf { it.isNotBlank() }
    val body = obj.str("body")?.take(4_096)?.takeIf { it.isNotBlank() }
    val appName = obj.str("appName")?.take(256)?.takeIf { it.isNotBlank() }
    if (title.isBlank() && subtitle == null && body == null && appName == null) return null
    val createdAt = (obj["createdAt"] as? JsonPrimitive)?.longOrNull
        ?: (obj["createdAt"] as? JsonPrimitive)?.doubleOrNull?.toLong()
        ?: 0L
    return HostDesktopNotificationEvent(
        notificationId = notificationId,
        appName = appName,
        bundleId = obj.str("bundleId")?.take(256)?.takeIf { it.isNotBlank() },
        appId = obj.str("appId")?.take(256)?.takeIf { it.isNotBlank() },
        title = title,
        subtitle = subtitle,
        body = body,
        createdAt = createdAt.coerceAtLeast(0L),
    )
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
    targetFps: Int? = null,
    routeLabel: String? = null,
): String? {
    val parts = ArrayList<String>(4)
    if (!routeLabel.isNullOrEmpty()) {
        parts.add(routeLabel)
    }
    if (width > 0 && height > 0) {
        parts.add("${width}×${height}")
    }
    if (targetFps != null && targetFps > 0) {
        if (fps != null) {
            parts.add("$fps/$targetFps fps")
        } else {
            parts.add("--/$targetFps fps")
        }
    } else if (fps != null) {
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
    hostActiveDisplayId: String? = null,
    isStageModeActive: Boolean = false,
): Boolean {
    if (isStageModeActive) return true
    if (cursor.displayId.isNotEmpty() && !hostActiveDisplayId.isNullOrEmpty() && cursor.displayId == hostActiveDisplayId) {
        return true
    }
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
    private val sendUploadChunk: (transferId: String, offset: Long, bytes: ByteArray) -> Boolean = { _, _, _ -> false },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val relayUrlProvider: () -> String? = { null },
    private val bindPhysicalSocket: ((DatagramSocket) -> Boolean)? = null,
    private val bindPhysicalIpv6Socket: ((DatagramSocket) -> Boolean)? = null,
    private val resolveOnPhysicalNetwork: ((String) -> InetAddress?)? = null,
    private val callbackDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    private val clockMs: () -> Long = {
        val boot = runCatching { android.os.SystemClock.elapsedRealtime() }.getOrDefault(0L)
        if (boot > 0L) boot else System.nanoTime() / 1_000_000L
    },
    private val onRequestFeatureRenegotiation: () -> Unit = {},
    private val micBackend: RemoteDesktopMicBackend = RemoteDesktopMicCapturer(),
    private val onDesktopNotification: ((HostDesktopNotificationEvent) -> Unit)? = null,
    private val isTransportVerified: () -> Boolean = { true },
    private val hardwareHevcDecoderSupportedProvider: () -> Boolean = ::detectHardwareHevcDecoderSupported,
    iconCacheRootDir: File? = null,
    iconCacheRootDirProvider: (() -> File?)? = null,
) {
    private class ActiveDesktopFileUpload(
        val requestId: String,
        val file: File,
        val displayName: String,
        val size: Long,
        val sha256: String,
        val priorBatchBytes: Long,
        val totalBatchBytes: Long,
    ) {
        @Volatile var uploadId: String? = null
        @Volatile var lastActivityMs: Long = System.currentTimeMillis()
        @Volatile var lastSentOffset: Long = -1L
        @Volatile var lastSentLength: Int = 0
        @Volatile var lastSentAtMs: Long = 0L
        val reading = AtomicBoolean(false)
        val result = CompletableDeferred<Result<String>>()
    }

    @Volatile private var activeFileUpload: ActiveDesktopFileUpload? = null
    @Volatile private var fileInputBatchJob: Job? = null
    @Volatile var lastFileInputPasted: Boolean = true
        private set
    private data class PendingMouseMove(
        val displayId: String?,
        val normX: Double,
        val normY: Double,
        val deltaX: Double?,
        val deltaY: Double?,
        val modifiers: List<String>?,
        val includeEmptyModifiers: Boolean,
    )

    private data class PendingTouchMove(
        val displayId: String?,
        val touches: List<RemoteDesktopTouchPoint>,
    )

    private val lock = Any()
    private val moveLock = Any()
    private var pendingMove: PendingMouseMove? = null
    private var moveFlushJob: Job? = null
    private var lastMoveSentMs: Long = -1_000L
    private var pendingTouchMove: PendingTouchMove? = null
    private var touchMoveFlushJob: Job? = null
    private var lastTouchMoveSentMs: Long = -1_000L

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

    private val viewportCapturersLock = Any()
    private val viewportBitmapCapturers = LinkedHashMap<UUID, () -> android.graphics.Bitmap?>()

    fun registerViewportBitmapCapturer(token: UUID, capturer: () -> android.graphics.Bitmap?) {
        synchronized(viewportCapturersLock) {
            viewportBitmapCapturers.remove(token)
            viewportBitmapCapturers[token] = capturer
        }
    }

    fun unregisterViewportBitmapCapturer(token: UUID) {
        synchronized(viewportCapturersLock) {
            viewportBitmapCapturers.remove(token)
        }
    }

    fun captureVisibleViewportBitmap(): android.graphics.Bitmap? {
        val active = synchronized(viewportCapturersLock) {
            viewportBitmapCapturers.entries.lastOrNull()?.value
        } ?: return null
        return active()
    }

    private val pendingClipboardReads = java.util.concurrent.ConcurrentHashMap<String, (Result<String>) -> Unit>()
    private val pendingClipboardWrites = java.util.concurrent.ConcurrentHashMap<String, (Result<Unit>) -> Unit>()
    private var copySyncReadJob: Job? = null
    private val trackedRequestIds = java.util.Collections.synchronizedSet(HashSet<String>())

    @Volatile private var screenOpen = false
    @Volatile private var surfaceEpochCounter = 0
    @Volatile private var needsFreshSurfaceOnNextStart = false
    @Volatile private var userRequestedViewOnly = false
    @Volatile private var clientDisplayMaxFps: Int = 60
    @Volatile private var startDispatchedSessionId: String? = null
    @Volatile private var startRequestId: String? = null
    @Volatile private var locallyStoppedSessionId: String? = null
    @Volatile private var healedControlSessionId: String? = null
    @Volatile private var featureRetryCount: Int = 0
    private var featureRetryJob: Job? = null
    @Volatile private var stageViewportPoints: RemoteDesktopStageViewport? = null
    @Volatile private var lastSentStageViewport: RemoteDesktopStageViewport? = null
    @Volatile private var stagePendingViewportPrevShownArea: RemoteDesktopStageRect? = null
    private var stageViewportDebounceJob: Job? = null
    private var stageSwitchingTimeoutJob: Job? = null
    private var stageSwitchingOverlayDelayJob: Job? = null
    private var stageSwitchingRevealJob: Job? = null
    private var stageSwitchingPostConfirmJob: Job? = null
    private var stageLayoutSettleTimeoutJob: Job? = null
    private var stageLayoutSettleRevealJob: Job? = null
    private var latestStageWindowActionReqId: String? = null
    @Volatile private var pendingStageModeReqId: String? = null
    @Volatile private var pendingStageModeDeadlineMs: Long = 0L
    @Volatile private var pendingPrivacyCoverReqId: String? = null
    @Volatile private var pendingPrivacyCoverDeadlineMs: Long = 0L
    @Volatile private var pendingMicReqId: String? = null
    @Volatile private var pendingMicDeadlineMs: Long = 0L
    @Volatile private var stageSwitchConfirmedForFrame = false
    @Volatile private var userPickedPointerMode = false
    @Volatile private var userPickedStageMode = false

    private fun stageFrameMatchesExpectedGeometry(
        videoW: Int,
        videoH: Int,
        shownArea: RemoteDesktopStageRect?,
    ): Boolean {
        if (videoW <= 0 || videoH <= 0) return false
        val staleArea = stagePendingViewportPrevShownArea
        val usableArea = if (shownArea != null && shownArea.width > 0 && shownArea.height > 0 && shownArea != staleArea) {
            shownArea
        } else {
            null
        }
        val vp = stageViewportPoints
        val targetAspect = when {
            usableArea != null -> usableArea.width.toDouble() / usableArea.height.toDouble()
            vp != null && vp.width > 0.0 && vp.height > 0.0 -> vp.width / vp.height
            else -> return true
        }
        val frameAspect = videoW.toDouble() / videoH.toDouble()
        return kotlin.math.abs(frameAspect - targetAspect) / targetAspect <= 0.14
    }

    private fun clearStageSwitchingJobsAndState() {
        stageSwitchingTimeoutJob?.cancel()
        stageSwitchingTimeoutJob = null
        stageSwitchingOverlayDelayJob?.cancel()
        stageSwitchingOverlayDelayJob = null
        stageSwitchingRevealJob?.cancel()
        stageSwitchingRevealJob = null
        stageSwitchingPostConfirmJob?.cancel()
        stageSwitchingPostConfirmJob = null
        stageSwitchConfirmedForFrame = false
        mutableUi.update { current ->
            if (current.stageSwitchingTarget != null || current.stageSwitchingOverlayVisible) {
                current.copy(
                    stageSwitchingTarget = null,
                    stageSwitchingOverlayVisible = false,
                ).withRefreshedActiveStageIcon()
            } else {
                current
            }
        }
    }

    private fun clearStageLayoutSettling() {
        stageLayoutSettleTimeoutJob?.cancel()
        stageLayoutSettleTimeoutJob = null
        stageLayoutSettleRevealJob?.cancel()
        stageLayoutSettleRevealJob = null
        stagePendingViewportPrevShownArea = null
        mutableUi.update { current ->
            if (current.stageLayoutSettling) current.copy(stageLayoutSettling = false) else current
        }
    }

    private fun beginStageLayoutSettling(
        prevShownArea: RemoteDesktopStageRect?,
        timeoutMs: Long = 850L,
    ) {
        stageLayoutSettleTimeoutJob?.cancel()
        stageLayoutSettleRevealJob?.cancel()
        stageLayoutSettleRevealJob = null
        stagePendingViewportPrevShownArea = prevShownArea
        mutableUi.update { current ->
            if (!current.stageLayoutSettling) current.copy(stageLayoutSettling = true) else current
        }
        stageLayoutSettleTimeoutJob = scope.launch {
            delay(timeoutMs)
            clearStageLayoutSettling()
        }
    }

    private fun markStageSwitchConfirmed() {
        stageSwitchConfirmedForFrame = true
        if (stageSwitchingPostConfirmJob == null) {
            stageSwitchingPostConfirmJob = scope.launch {
                delay(550L)
                stageSwitchingPostConfirmJob = null
                clearStageSwitchingJobsAndState()
            }
        }
        tryScheduleStageRevealOnMatchingFrame()
    }

    private fun tryScheduleStageRevealOnMatchingFrame() {
        val live = mutableUi.value
        val shownArea = live.hostState?.stage?.shownArea
        if (stagePendingViewportPrevShownArea != null && shownArea != null && shownArea != stagePendingViewportPrevShownArea) {
            stagePendingViewportPrevShownArea = null
        }
        if (
            live.stageLayoutSettling &&
            live.hostState?.stage?.mode == RemoteDesktopStageMode.Stage &&
            stageFrameMatchesExpectedGeometry(live.videoWidth, live.videoHeight, shownArea) &&
            stageLayoutSettleRevealJob == null
        ) {
            stageLayoutSettleRevealJob = scope.launch {
                delay(80L)
                stageLayoutSettleRevealJob = null
                clearStageLayoutSettling()
            }
        }
        if (
            stageSwitchConfirmedForFrame &&
            live.stageSwitchingTarget != null &&
            stageFrameMatchesExpectedGeometry(live.videoWidth, live.videoHeight, shownArea) &&
            stageSwitchingRevealJob == null
        ) {
            stageSwitchingRevealJob = scope.launch {
                delay(90L)
                stageSwitchingRevealJob = null
                clearStageSwitchingJobsAndState()
            }
        }
    }

    @Volatile private var notificationsFeatureNegotiated: Boolean = false

    fun setNotificationsFeatureNegotiated(negotiated: Boolean) {
        notificationsFeatureNegotiated = negotiated
    }

    fun setHevcFeatureNegotiated(negotiated: Boolean) {
        mutableUi.update { current ->
            if (current.hevcNegotiated == negotiated) current else current.copy(hevcNegotiated = negotiated)
        }
    }

    fun setMomentumFeatureNegotiated(negotiated: Boolean) {
        mutableUi.update { current ->
            if (current.momentumNegotiated == negotiated) current else current.copy(momentumNegotiated = negotiated)
        }
    }

    private fun pluginMonotonicMs(): Long {
        val boot = runCatching { SystemClock.elapsedRealtime() }.getOrDefault(0L)
        return if (boot > 0L) boot else System.nanoTime() / 1_000_000L
    }

    private data class PendingStagePluginContinuousPayload(
        val controlId: String,
        val event: StagePluginActionEvent,
        val value: StagePluginValueUi?,
        val imu: StagePluginImuSampleUi?,
    )

    private val pluginContinuousLock = Any()
    private val pluginSliderProtectedUntilMs = HashMap<String, Long>()
    private val pluginLastContinuousSentAtMs = HashMap<String, Long>()
    private val pluginPendingContinuous = HashMap<String, PendingStagePluginContinuousPayload>()
    private val pluginContinuousJobs = HashMap<String, Job>()

    private fun clearStagePluginContinuousQueues() {
        val jobs = synchronized(pluginContinuousLock) {
            val copy = pluginContinuousJobs.values.toList()
            pluginContinuousJobs.clear()
            pluginPendingContinuous.clear()
            pluginLastContinuousSentAtMs.clear()
            pluginSliderProtectedUntilMs.clear()
            copy
        }
        jobs.forEach { it.cancel() }
    }

    fun setStagePluginsFeatureNegotiated(negotiated: Boolean) {
        if (!negotiated) {
            clearStagePluginContinuousQueues()
        }
        mutableUi.update { current ->
            if (current.stagePluginsNegotiated == negotiated && (negotiated || current.stagePluginSurface == null)) {
                current
            } else if (!negotiated) {
                current.copy(
                    stagePluginsNegotiated = false,
                    stagePluginSurface = null,
                    stagePluginState = emptyMap(),
                    stagePluginRevision = 0,
                )
            } else {
                current.copy(stagePluginsNegotiated = true)
            }
        }
    }

    fun sendStagePluginAction(
        controlId: String,
        event: StagePluginActionEvent,
        value: StagePluginValueUi? = null,
        imu: StagePluginImuSampleUi? = null,
        isScrubDelta: Boolean = false,
    ) {
        val snap = mutableUi.value
        val sessionId = snap.sessionId ?: return
        val surface = snap.stagePluginSurface ?: return
        if (!snap.stageNegotiated || !snap.stagePluginsNegotiated || !snap.controlEnabled) return
        val pluginId = surface.pluginId

        val isImmediateDiscrete =
            event == StagePluginActionEvent.Tap ||
                event == StagePluginActionEvent.Down ||
                event == StagePluginActionEvent.Up ||
                (event == StagePluginActionEvent.Shuttle && value?.numberOrNull == 0.0) ||
                (event == StagePluginActionEvent.Change && value?.stringOrNull != null)

        val nowMs = pluginMonotonicMs()
        if (!isImmediateDiscrete) {
            val qk = "$controlId:${event.wireName}"
            if (event == StagePluginActionEvent.Change && value != null && !isScrubDelta) {
                synchronized(pluginContinuousLock) {
                    pluginSliderProtectedUntilMs[controlId] = nowMs + 220L
                }
                mutableUi.update { cur ->
                    if (cur.stagePluginSurface?.pluginId == pluginId) {
                        cur.copy(stagePluginState = cur.stagePluginState + (controlId to value))
                    } else {
                        cur
                    }
                }
            }
            var dispatchNowPayload: PendingStagePluginContinuousPayload? = null
            synchronized(pluginContinuousLock) {
                val mergedPayload = if (isScrubDelta && event == StagePluginActionEvent.Change) {
                    val nextD = value?.numberOrNull ?: 0.0
                    val prevD = pluginPendingContinuous[qk]?.value?.numberOrNull ?: 0.0
                    PendingStagePluginContinuousPayload(
                        controlId = controlId,
                        event = event,
                        value = StagePluginValueUi.NumberVal(prevD + nextD),
                        imu = imu,
                    )
                } else {
                    PendingStagePluginContinuousPayload(
                        controlId = controlId,
                        event = event,
                        value = value,
                        imu = imu,
                    )
                }
                pluginPendingContinuous[qk] = mergedPayload
                if (pluginContinuousJobs[qk] == null) {
                    val lastAt = pluginLastContinuousSentAtMs[qk] ?: (nowMs - 1_000L)
                    val elapsed = nowMs - lastAt
                    if (elapsed >= 33L) {
                        pluginLastContinuousSentAtMs[qk] = nowMs
                        dispatchNowPayload = pluginPendingContinuous.remove(qk)
                    } else {
                        val waitMs = (33L - elapsed).coerceAtLeast(1L)
                        pluginContinuousJobs[qk] = scope.launch {
                            delay(waitMs)
                            var delayedPayload: PendingStagePluginContinuousPayload? = null
                            synchronized(pluginContinuousLock) {
                                pluginContinuousJobs.remove(qk)
                                delayedPayload = pluginPendingContinuous.remove(qk)
                                if (delayedPayload != null) {
                                    pluginLastContinuousSentAtMs[qk] = pluginMonotonicMs()
                                }
                            }
                            val p = delayedPayload ?: return@launch
                            val live = mutableUi.value
                            if (live.sessionId != sessionId || live.stagePluginSurface?.pluginId != pluginId) return@launch
                            sendControlOffMainThread(
                                payload = buildHostDesktopStagePluginActionPayload(
                                    requestId = connectionRequestId(),
                                    sessionId = sessionId,
                                    pluginId = pluginId,
                                    controlId = p.controlId,
                                    event = p.event,
                                    value = p.value,
                                    imu = p.imu,
                                ),
                            )
                        }
                    }
                }
            }
            val immediate = dispatchNowPayload
            if (immediate != null) {
                sendControlOffMainThread(
                    payload = buildHostDesktopStagePluginActionPayload(
                        requestId = connectionRequestId(),
                        sessionId = sessionId,
                        pluginId = pluginId,
                        controlId = immediate.controlId,
                        event = immediate.event,
                        value = immediate.value,
                        imu = immediate.imu,
                    ),
                )
            }
            return
        }

        val flushedList = ArrayList<PendingStagePluginContinuousPayload>()
        val cancelledJobs = ArrayList<Job>()
        synchronized(pluginContinuousLock) {
            for (ev in listOf(StagePluginActionEvent.Change, StagePluginActionEvent.Shuttle, StagePluginActionEvent.Imu)) {
                val qk = "$controlId:${ev.wireName}"
                pluginContinuousJobs.remove(qk)?.let { cancelledJobs.add(it) }
                pluginPendingContinuous.remove(qk)?.let { flushedList.add(it) }
            }
        }
        cancelledJobs.forEach { it.cancel() }
        for (pending in flushedList) {
            sendControlOffMainThread(
                payload = buildHostDesktopStagePluginActionPayload(
                    requestId = connectionRequestId(),
                    sessionId = sessionId,
                    pluginId = pluginId,
                    controlId = pending.controlId,
                    event = pending.event,
                    value = pending.value,
                    imu = pending.imu,
                ),
            )
        }
        if (event == StagePluginActionEvent.Change && value != null) {
            mutableUi.update { cur ->
                if (cur.stagePluginSurface?.pluginId == pluginId) {
                    cur.copy(stagePluginState = cur.stagePluginState + (controlId to value))
                } else {
                    cur
                }
            }
        }
        sendControlOffMainThread(
            payload = buildHostDesktopStagePluginActionPayload(
                requestId = connectionRequestId(),
                sessionId = sessionId,
                pluginId = pluginId,
                controlId = controlId,
                event = event,
                value = value,
                imu = imu,
            ),
        )
    }

    fun setDesktopNotificationsEnabled(enabled: Boolean): Boolean {
        if (!isReady() || !notificationsFeatureNegotiated) return false
        mutableUi.update { current ->
            val baseState = current.hostState ?: HostDesktopStateUi()
            current.copy(
                hostState = baseState.copy(
                    policy = baseState.policy.copy(forwardNotifications = enabled),
                ),
            )
        }
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        sendControlOffMainThread(
            payload = buildHostDesktopNotificationsSetPayload(
                enabled = enabled,
                requestId = reqId,
            ),
            coalescableKey = "desktop_notifications_set",
        )
        return true
    }

    fun setStageFeatureNegotiated(negotiated: Boolean) {
        var upgradeSid: String? = null
        mutableUi.update { current ->
            val hostAllowsStage = current.hostState == null ||
                current.hostState.platform == "darwin" ||
                current.hostState.platform == "win32"
            val nextMode = if (negotiated && !userPickedStageMode && hostAllowsStage) {
                RemoteDesktopStageMode.Stage
            } else {
                current.stageMode
            }
            if (
                negotiated &&
                hostAllowsStage &&
                nextMode == RemoteDesktopStageMode.Stage &&
                current.sessionId != null &&
                startDispatchedSessionId == current.sessionId &&
                pendingStageModeReqId == null &&
                current.hostState?.stage?.mode != RemoteDesktopStageMode.Stage
            ) {
                upgradeSid = current.sessionId
            }
            if (current.stageNegotiated == negotiated && current.stageMode == nextMode) {
                current
            } else {
                current.copy(
                    stageNegotiated = negotiated,
                    stageMode = nextMode,
                    pointerMode = if (negotiated && nextMode == RemoteDesktopStageMode.Stage && !userPickedPointerMode) {
                        RemoteDesktopPointerMode.DirectTouch
                    } else {
                        current.pointerMode
                    },
                )
            }
        }
        val sid = upgradeSid
        if (sid != null && isReady()) {
            beginStageLayoutSettling(mutableUi.value.hostState?.stage?.shownArea, timeoutMs = 1_100L)
            val reqId = connectionRequestId()
            pendingStageModeReqId = reqId
            pendingStageModeDeadlineMs = clockMs() + 6_000L
            trackedRequestIds.add(reqId)
            val vpSnapshot = stageViewportPoints
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    stageMode = RemoteDesktopStageMode.Stage,
                    viewportPoints = vpSnapshot,
                    requestKeyframe = true,
                ),
                onDispatched = { sent ->
                    onStageViewportDispatched(sid, vpSnapshot, sent)
                },
            )
        }
    }

    private fun onStageViewportDispatched(
        sid: String,
        sentViewport: RemoteDesktopStageViewport?,
        sent: Boolean,
    ) {
        if (sentViewport == null || mutableUi.value.sessionId != sid || controlTxClosed.get()) return
        if (sent) {
            lastSentStageViewport = sentViewport
            return
        }
        if (stageViewportDebounceJob?.isActive != true) {
            stageViewportDebounceJob = scope.launch {
                delay(180L)
                if (!controlTxClosed.get() && mutableUi.value.sessionId == sid) {
                    flushPendingStageViewportIfNeeded()
                }
            }
        }
    }

    private fun flushPendingStageViewportIfNeeded() {
        val cur = mutableUi.value
        val sid = cur.sessionId ?: return
        if (!cur.isStageModeActive || startDispatchedSessionId != sid || !isReady() || pendingForegroundResumeSid == sid) return
        val pending = stageViewportPoints ?: return
        if (pending.isEquivalentTo(lastSentStageViewport)) return
        stageViewportDebounceJob?.cancel()
        stageViewportDebounceJob = null
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        sendControlOffMainThread(
            buildHostDesktopConfigurePayload(
                sessionId = sid,
                requestId = reqId,
                stageMode = RemoteDesktopStageMode.Stage,
                viewportPoints = pending,
                requestKeyframe = true,
            ),
            onDispatched = { sent ->
                onStageViewportDispatched(sid, pending, sent)
            },
        )
    }

    fun updateStageViewport(widthDp: Float, heightDp: Float, scale: Float) {
        if (!widthDp.isFinite() || !heightDp.isFinite() || widthDp < 80f || heightDp < 80f) return
        val clampedScale = (if (scale.isFinite()) scale else 2f).toDouble().coerceIn(1.0, 4.0)
        val next = RemoteDesktopStageViewport(
            width = widthDp.toDouble().coerceIn(80.0, 8192.0),
            height = heightDp.toDouble().coerceIn(80.0, 8192.0),
            scale = clampedScale,
        )
        if (next.isEquivalentTo(stageViewportPoints) && next.isEquivalentTo(lastSentStageViewport)) return
        stageViewportPoints = next
        val cur = mutableUi.value
        val sid = cur.sessionId ?: return
        if (!cur.isStageModeActive || startDispatchedSessionId != sid || !isReady() || pendingForegroundResumeSid == sid) return
        val prevSent = lastSentStageViewport
        if (next.isEquivalentTo(prevSent)) return
        stageViewportDebounceJob?.cancel()
        stageViewportDebounceJob = null
        val isDiscreteVerticalConsoleSnap = prevSent != null &&
            kotlin.math.abs(next.width - prevSent.width) < 4.0 &&
            kotlin.math.abs(next.height - prevSent.height) >= 48.0 &&
            kotlin.math.abs(next.scale - prevSent.scale) < 0.05
        if (prevSent == null || isDiscreteVerticalConsoleSnap) {
            if (prevSent == null) {
                if (cur.videoWidth > 0 && !stageFrameMatchesExpectedGeometry(cur.videoWidth, cur.videoHeight, null)) {
                    beginStageLayoutSettling(cur.hostState?.stage?.shownArea, timeoutMs = 950L)
                }
            } else {
                val prevAspect = (prevSent.width / prevSent.height).coerceAtLeast(0.01)
                val nextAspect = next.width / next.height
                if (kotlin.math.abs(nextAspect - prevAspect) / prevAspect > 0.05) {
                    beginStageLayoutSettling(cur.hostState?.stage?.shownArea, timeoutMs = 950L)
                }
            }
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    stageMode = RemoteDesktopStageMode.Stage,
                    viewportPoints = next,
                    requestKeyframe = true,
                ),
                onDispatched = { sent ->
                    onStageViewportDispatched(sid, next, sent)
                },
            )
            return
        }
        val prevAspect = (prevSent.width / prevSent.height).coerceAtLeast(0.01)
        val nextAspect = next.width / next.height
        if (kotlin.math.abs(nextAspect - prevAspect) / prevAspect > 0.05) {
            beginStageLayoutSettling(cur.hostState?.stage?.shownArea, timeoutMs = 950L)
        }
        stageViewportDebounceJob = scope.launch {
            delay(120L)
            val live = mutableUi.value
            val latestViewport = stageViewportPoints ?: return@launch
            if (live.sessionId != sid || !live.isStageModeActive || startDispatchedSessionId != sid || !isReady()) return@launch
            if (latestViewport.isEquivalentTo(lastSentStageViewport)) return@launch
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    stageMode = RemoteDesktopStageMode.Stage,
                    viewportPoints = latestViewport,
                    requestKeyframe = true,
                ),
                onDispatched = { sent ->
                    onStageViewportDispatched(sid, latestViewport, sent)
                },
            )
        }
    }

    fun setStageMode(mode: RemoteDesktopStageMode) {
        val cur = mutableUi.value
        if (!cur.isStageSupported && mode == RemoteDesktopStageMode.Stage) return
        if (cur.stageMode != mode) {
            releaseAllMouseButtons(sendWireEvents = true)
        }
        userPickedStageMode = true
        clearStageSwitchingJobsAndState()
        if (mode == RemoteDesktopStageMode.Stage) {
            beginStageLayoutSettling(cur.hostState?.stage?.shownArea, timeoutMs = 1_100L)
        } else {
            clearStageLayoutSettling()
        }
        mutableUi.update { current ->
            current.copy(
                stageMode = mode,
                stageSwitchingTarget = null,
                stageSwitchingOverlayVisible = false,
                stageTextFocus = StageTextFocusUi(),
                stageTapFocusSettlement = null,
                stageLauncherRequestedOpen = false,
                pointerMode = if (mode == RemoteDesktopStageMode.Stage && !userPickedPointerMode) {
                    RemoteDesktopPointerMode.DirectTouch
                } else {
                    current.pointerMode
                },
            )
        }
        if (mode == RemoteDesktopStageMode.Desktop) {
            lastSentStageViewport = null
        }
        val sid = cur.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady() && cur.stageNegotiated) {
            val reqId = connectionRequestId()
            pendingStageModeReqId = reqId
            pendingStageModeDeadlineMs = clockMs() + 6_000L
            trackedRequestIds.add(reqId)
            val vpSnapshot = if (mode == RemoteDesktopStageMode.Stage) stageViewportPoints else null
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    stageMode = mode,
                    viewportPoints = vpSnapshot,
                    privacyCover = if (desiredStagePrivacyCover) true else null,
                    requestKeyframe = true,
                ),
                onDispatched = { sent ->
                    if (sent && mode == RemoteDesktopStageMode.Stage && vpSnapshot != null && mutableUi.value.sessionId == sid) {
                        lastSentStageViewport = vpSnapshot
                    }
                },
            )
        }
    }

    @Volatile private var lastStageLauncherFullReqMs: Long = 0L
    @Volatile private var stageLauncherOpen: Boolean = false

    fun setStageLauncherOpen(open: Boolean) {
        if (stageLauncherOpen == open) return
        stageLauncherOpen = open
        if (open) {
            requestStageLauncher(includeThumbnails = true, force = true)
        }
    }

    fun requestStageLauncher(
        query: String? = null,
        includeThumbnails: Boolean = true,
        force: Boolean = false,
    ) {
        val cur = mutableUi.value
        val sid = cur.sessionId ?: return
        if (!cur.stageNegotiated || !isReady()) return
        if (cur.hostState?.activeSessionId != sid) return
        val now = clockMs()
        if (query.isNullOrBlank() && includeThumbnails) {
            if (!force && cur.stageLauncher.loading && (now - lastStageLauncherFullReqMs) < 900L) {
                return
            }
            if (!force && (now - lastStageLauncherFullReqMs) < 360L && cur.stageLauncher.updatedAtMs > 0L) {
                return
            }
            lastStageLauncherFullReqMs = now
        }
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        val knownIds = stageHostIconStore.knownAppIds()
        mutableUi.update { it.copy(stageLauncher = it.stageLauncher.copy(loading = true, error = null)) }
        val sent = sendControlOffMainThread(
            buildHostDesktopStageLauncherListPayload(
                sessionId = sid,
                requestId = reqId,
                query = query,
                includeThumbnails = includeThumbnails,
                knownIconAppIds = knownIds,
            ),
        )
        if (!sent) {
            trackedRequestIds.remove(reqId)
            mutableUi.update { it.copy(stageLauncher = it.stageLauncher.copy(loading = false)) }
        }
    }

    private var latestStageMenuSearchReqId: String? = null
    private val pendingStageQuitNames = java.util.concurrent.ConcurrentHashMap<String, String>()
    private val stageTapFocusSeq = java.util.concurrent.atomic.AtomicInteger(0)
    @Volatile private var desiredStagePrivacyCover: Boolean = false

    fun setStagePrivacyCover(enabled: Boolean) {
        val cur = mutableUi.value
        if (!cur.isStageSupported) return
        desiredStagePrivacyCover = enabled
        mutableUi.update { it.copy(stagePrivacyCover = enabled) }
        val sid = cur.sessionId ?: return
        if (startDispatchedSessionId != sid || !isReady()) return
        val reqId = connectionRequestId()
        pendingPrivacyCoverReqId = reqId
        pendingPrivacyCoverDeadlineMs = clockMs() + 2_500L
        trackedRequestIds.add(reqId)
        sendControlOffMainThread(
            buildHostDesktopConfigurePayload(
                sessionId = sid,
                requestId = reqId,
                privacyCover = enabled,
            ),
        )
    }

    fun requestStageMenu(parentPath: List<Int>? = null, query: String? = null) {
        val cur = mutableUi.value
        val sid = cur.sessionId ?: return
        if (!cur.stageNegotiated || !isReady()) return
        val trimmedQuery = query?.trim()
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        if (!trimmedQuery.isNullOrEmpty()) {
            latestStageMenuSearchReqId = reqId
        }
        mutableUi.update { it.copy(stageMenu = it.stageMenu.copy(loading = true)) }
        val sent = sendControlOffMainThread(
            buildHostDesktopStageMenuListPayload(
                sessionId = sid,
                requestId = reqId,
                pid = cur.hostState?.stage?.activePid,
                parentPath = parentPath,
                query = trimmedQuery,
            ),
        )
        if (!sent) {
            trackedRequestIds.remove(reqId)
            mutableUi.update { it.copy(stageMenu = it.stageMenu.copy(loading = false)) }
        }
    }

    fun invokeStageMenuItem(item: StageMenuItemUi) {
        val cur = mutableUi.value
        val sid = cur.sessionId ?: return
        if (!cur.stageNegotiated || !cur.controlEnabled || !item.enabled || item.hasSubmenu || !isReady()) return
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        sendControlOffMainThread(
            buildHostDesktopStageMenuInvokePayload(
                sessionId = sid,
                menuPath = item.menuPath,
                requestId = reqId,
                pid = cur.hostState?.stage?.activePid,
            ),
        )
    }

    fun performStageWindowAction(
        action: StageWindowActionKind,
        windowId: String? = null,
        pid: Int? = null,
        bundleId: String? = null,
        appId: String? = null,
        appName: String? = null,
        splitRatio: Double? = null,
    ) {
        val cur = mutableUi.value
        val sid = cur.sessionId ?: return
        if (!cur.stageNegotiated || !isReady()) return
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        if (action == StageWindowActionKind.Close && !windowId.isNullOrBlank()) {
            mutableUi.update { current ->
                current.copy(
                    stageLauncher = current.stageLauncher.copy(
                        windows = current.stageLauncher.windows.filterNot { it.windowId == windowId },
                    ),
                )
            }
        } else if (action == StageWindowActionKind.QuitApp) {
            pendingStageQuitNames[reqId] = appName.orEmpty().trim()
            val targetBundleLower = bundleId?.trim()?.lowercase(java.util.Locale.ROOT)?.takeIf { it.isNotEmpty() }
            val targetAppIdLower = appId?.trim()?.lowercase(java.util.Locale.ROOT)?.takeIf { it.isNotEmpty() }
            val targetPid = pid?.takeIf { it > 0 }
            mutableUi.update { current ->
                val nextWindows = current.stageLauncher.windows.filterNot { w ->
                    (!windowId.isNullOrBlank() && w.windowId == windowId) ||
                        (targetPid != null && w.pid == targetPid) ||
                        (targetBundleLower != null && w.bundleId?.lowercase(java.util.Locale.ROOT) == targetBundleLower)
                }
                val nextApps = current.stageLauncher.apps.map { a ->
                    val matchesApp = (targetPid != null && a.pid == targetPid) ||
                        (targetBundleLower != null && (
                            a.bundleId?.lowercase(java.util.Locale.ROOT) == targetBundleLower ||
                                a.appId.lowercase(java.util.Locale.ROOT) == targetBundleLower
                            )) ||
                        (targetAppIdLower != null && a.appId.lowercase(java.util.Locale.ROOT) == targetAppIdLower)
                    if (matchesApp) {
                        a.copy(isRunning = false, windowCount = 0, pid = null)
                    } else {
                        a
                    }
                }
                current.copy(
                    stageLauncher = current.stageLauncher.copy(
                        windows = nextWindows,
                        apps = nextApps,
                    ),
                )
            }
        }
        val triggersSwitchOverlay = action == StageWindowActionKind.Focus ||
            action == StageWindowActionKind.OpenApp ||
            action == StageWindowActionKind.NewWindow
        if (triggersSwitchOverlay ||
            action == StageWindowActionKind.QuitApp ||
            (action == StageWindowActionKind.Close && !windowId.isNullOrBlank() && cur.hostState?.stage?.activeWindowId == windowId)
        ) {
            releaseMouseButtonsForTargetSwitch()
        }
        if (triggersSwitchOverlay) {
            flushPendingStageViewportIfNeeded()
            val lookupIcon = stageHostIconStore.lookup(appId, bundleId)
            latestStageWindowActionReqId = reqId
            stageSwitchConfirmedForFrame = false
            stageSwitchingTimeoutJob?.cancel()
            stageSwitchingOverlayDelayJob?.cancel()
            stageSwitchingRevealJob?.cancel()
            stageSwitchingRevealJob = null
            stageSwitchingPostConfirmJob?.cancel()
            stageSwitchingPostConfirmJob = null
            mutableUi.update { current ->
                current.copy(
                    stageTargetWindowId = windowId ?: current.stageTargetWindowId,
                    stageLauncherRequestedOpen = false,
                    stageTextFocus = StageTextFocusUi(),
                    stageTapFocusSettlement = null,
                    stageSwitchingOverlayVisible = false,
                    stageSwitchingTarget = StageSwitchingTargetUi(
                        appId = appId ?: bundleId,
                        bundleId = bundleId,
                        appName = appName.orEmpty(),
                        windowId = windowId,
                        originWindowId = current.hostState?.stage?.activeWindowId,
                        iconPngBase64 = lookupIcon,
                        startedAtMs = clockMs(),
                    ),
                ).withRefreshedActiveStageIcon()
            }
            stageSwitchingOverlayDelayJob = scope.launch {
                delay(220L)
                mutableUi.update { current ->
                    if (current.stageSwitchingTarget != null) current.copy(stageSwitchingOverlayVisible = true) else current
                }
            }
            val switchTimeoutMs = if (action == StageWindowActionKind.OpenApp) 22_000L else 4_500L
            stageSwitchingTimeoutJob = scope.launch {
                delay(switchTimeoutMs)
                clearStageSwitchingJobsAndState()
            }
        }
        val sent = sendControlOffMainThread(
            buildHostDesktopStageWindowActionPayload(
                sessionId = sid,
                action = action,
                requestId = reqId,
                windowId = windowId,
                pid = pid,
                bundleId = bundleId,
                appId = appId,
                appName = appName,
                splitRatio = splitRatio,
            ),
        )
        if (!sent) {
            trackedRequestIds.remove(reqId)
            pendingStageQuitNames.remove(reqId)
            if (triggersSwitchOverlay) {
                clearStageSwitchingJobsAndState()
            }
        }
    }

    fun commitStageText(text: String, backspacesBefore: Int = 0) {
        val cur = mutableUi.value
        val sid = cur.sessionId ?: return
        if (!cur.controlEnabled || !isReady()) return
        val safeBackspaces = backspacesBefore.coerceIn(0, 4096)
        if (text.isEmpty() && safeBackspaces <= 0) return
        val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
        if (normalized.length > 1 && '\n' in normalized) {
            if (cur.mouseSwitchState.heldButtons.isEmpty() && cur.stickyModifiers.isNotEmpty()) {
                clearStickyModifiers()
            }
            if (safeBackspaces > 0) {
                if (cur.isStageModeActive) {
                    val reqId = connectionRequestId()
                    trackedRequestIds.add(reqId)
                    dispatchRealtimeControl(
                        payload = buildHostDesktopStageTextCommitPayload(
                            sessionId = sid,
                            text = "",
                            backspacesBefore = safeBackspaces,
                            requestId = reqId,
                        ),
                        reliable = true,
                        coalescableKey = null,
                    )
                } else {
                    sendRepeatedKeyPress("Backspace", safeBackspaces)
                }
            }
            writeRemoteClipboardAndPaste(normalized) {}
            return
        }
        if (cur.isStageModeActive) {
            if (cur.mouseSwitchState.heldButtons.isEmpty() && cur.stickyModifiers.isNotEmpty()) {
                clearStickyModifiers()
            }
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            dispatchRealtimeControl(
                payload = buildHostDesktopStageTextCommitPayload(
                    sessionId = sid,
                    text = text,
                    backspacesBefore = safeBackspaces.takeIf { it > 0 },
                    requestId = reqId,
                ),
                reliable = true,
                coalescableKey = null,
            )
        } else {
            if (safeBackspaces > 0) {
                sendRepeatedKeyPress("Backspace", safeBackspaces)
            }
            if (text.isNotEmpty()) {
                handleDirectKeyboardText(text)
            }
        }
    }

    fun clearStageNotice() {
        mutableUi.update { if (it.stageNotice == null) it else it.copy(stageNotice = null) }
    }

    fun clearStageLauncherRequestedOpen() {
        mutableUi.update { if (!it.stageLauncherRequestedOpen) it else it.copy(stageLauncherRequestedOpen = false) }
    }

    fun updateClientDisplayRefreshHz(rawHz: Float) {
        if (!rawHz.isFinite() || rawHz <= 0f) return
        val clamped = kotlin.math.round(rawHz).toInt().coerceIn(60, 120)
        if (clamped == clientDisplayMaxFps) return
        clientDisplayMaxFps = clamped
        val sid = mutableUi.value.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    clientMaxFps = clamped,
                ),
            )
        }
    }

    private fun resolveDesiredControl(policy: RemoteDesktopPolicyUi? = mutableUi.value.hostState?.policy): Boolean =
        !userRequestedViewOnly && (policy?.allowInput != false)
    @Volatile private var udpClient: RemoteDesktopUdpClient? = null
    // Unknown handshake: omit JSON extensions, but keep the live UDP offer's last confirmed permission.
    @Volatile var hostSupportsP2pV2: Boolean? = null
        set(value) {
            field = value
            if (value != null) udpClient?.hostAllowsV2 = value
        }
    private fun udpGeneration(generation: Int? = udpClient?.candidateGeneration): Int? =
        generation?.takeIf { it > 0 && hostSupportsP2pV2 == true }
    private val audioPlayer = RemoteDesktopAudioPlayer()
    private val statsTracker = RemoteDesktopStatsTracker()
    private val pendingStateReadSentAtMs = java.util.concurrent.ConcurrentHashMap<String, Long>()
    @Volatile private var lastUdpRttAtMs: Long = Long.MIN_VALUE / 2
    private var telemetryJob: Job? = null
    private val ioScope = CoroutineScope(
        scope.coroutineContext + SupervisorJob(scope.coroutineContext[Job]) + ioDispatcher,
    )
    private val stageHostIconStore: StageHostIconDiskStore = StageHostIconDiskStore.forAppProvider(
        rootProvider = iconCacheRootDirProvider,
        explicitRootDir = iconCacheRootDir,
        hostId = hostId,
        onWarmLoaded = {
            mutableUi.update { it.withRefreshedActiveStageIcon() }
        },
    )

    private fun RemoteDesktopUiState.withRefreshedActiveStageIcon(): RemoteDesktopUiState {
        val switching = stageSwitchingTarget
        val explicitAppId = if (switching != null) {
            switching.appId?.takeIf { it.isNotBlank() } ?: switching.bundleId?.takeIf { it.isNotBlank() }
        } else {
            activeStageBundleId
        }
        val bundleId = if (switching != null) {
            switching.bundleId?.takeIf { it.isNotBlank() } ?: explicitAppId
        } else {
            activeStageBundleId
        }
        val resolved = if (explicitAppId != null || bundleId != null) {
            stageHostIconStore.lookup(explicitAppId, bundleId)
        } else {
            null
        }
        return if (resolved == cachedActiveStageIconBase64) this else copy(cachedActiveStageIconBase64 = resolved)
    }

    fun purgeHostIconCache() {
        stageHostIconStore.purge()
        mutableUi.update {
            if (it.cachedActiveStageIconBase64 == null) it else it.copy(cachedActiveStageIconBase64 = null)
        }
    }
    private sealed interface ControlTxEntry {
        data class Ordered(
            val payload: JsonObject,
            val allowAfterStop: Boolean,
            val onDispatched: ((Boolean) -> Unit)? = null,
        ) : ControlTxEntry

        class Coalescable(
            val key: String,
            var payload: JsonObject,
        ) : ControlTxEntry
    }

    private val controlTxClosed = AtomicBoolean(false)
    private val controlTxLock = Any()
    private val controlTxQueue = ArrayDeque<ControlTxEntry>()
    private var controlTxDrainScheduled = false
    @Volatile private var controlTxThread: Thread? = null
    private val controlTxExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "orbis-rdp-ctl-tx").apply {
            isDaemon = true
            priority = Thread.MAX_PRIORITY
            controlTxThread = this
        }
    }

    private fun hasAndroidMainLooper(): Boolean =
        runCatching { android.os.Looper.getMainLooper() != null }.getOrDefault(false)

    private fun clearControlTxQueue() {
        val dropped = synchronized(controlTxLock) {
            val list = controlTxQueue.toList()
            controlTxQueue.clear()
            list
        }
        for (entry in dropped) {
            if (entry is ControlTxEntry.Ordered) {
                runCatching { entry.onDispatched?.invoke(false) }
            }
        }
    }

    private fun dropPendingCoalescableControls(vararg keys: String, trailingOnly: Boolean = false) {
        if (keys.isEmpty()) return
        synchronized(controlTxLock) {
            if (controlTxQueue.isEmpty()) return
            if (trailingOnly) {
                for (idx in controlTxQueue.lastIndex downTo 0) {
                    val entry = controlTxQueue[idx]
                    if (entry is ControlTxEntry.Ordered) break
                    if (entry is ControlTxEntry.Coalescable && entry.key in keys) {
                        controlTxQueue.removeAt(idx)
                    }
                }
            } else {
                controlTxQueue.removeAll { entry ->
                    entry is ControlTxEntry.Coalescable && entry.key in keys
                }
            }
        }
    }

    private fun scheduleControlTxDrainLocked(): Boolean {
        if (controlTxDrainScheduled) return true
        controlTxDrainScheduled = true
        return runCatching {
            controlTxExecutor.execute(::drainControlTxOnTxThread)
            true
        }.getOrElse {
            controlTxDrainScheduled = false
            false
        }
    }

    private fun drainControlTxOnTxThread() {
        while (true) {
            val next = synchronized(controlTxLock) {
                val head = controlTxQueue.removeFirstOrNull()
                if (head == null) {
                    controlTxDrainScheduled = false
                    return
                }
                head
            }
            when (next) {
                is ControlTxEntry.Ordered -> {
                    if (controlTxClosed.get() && !next.allowAfterStop) {
                        runCatching { next.onDispatched?.invoke(false) }
                        continue
                    }
                    val sent = if (next.allowAfterStop || isReady()) {
                        runCatching { sendControl(next.payload) }.getOrDefault(false)
                    } else {
                        false
                    }
                    runCatching { next.onDispatched?.invoke(sent) }
                }
                is ControlTxEntry.Coalescable -> {
                    if (controlTxClosed.get()) continue
                    if (isReady()) {
                        runCatching { sendControl(next.payload) }
                    }
                }
            }
        }
    }

    private fun sendControlOffMainThread(
        payload: JsonObject,
        coalescableKey: String? = null,
        allowAfterStop: Boolean = false,
        onDispatched: ((Boolean) -> Unit)? = null,
    ): Boolean {
        if (!hasAndroidMainLooper() || Thread.currentThread() === controlTxThread) {
            val ok = sendControl(payload)
            onDispatched?.invoke(ok)
            return ok
        }
        if (!allowAfterStop && !isReady()) {
            onDispatched?.invoke(false)
            return false
        }
        if (controlTxClosed.get()) {
            val ok = sendControl(payload)
            onDispatched?.invoke(ok)
            return ok
        }
        val scheduled = synchronized(controlTxLock) {
            if (coalescableKey != null && onDispatched == null) {
                var merged = false
                for (idx in controlTxQueue.lastIndex downTo 0) {
                    when (val existing = controlTxQueue[idx]) {
                        is ControlTxEntry.Ordered -> break
                        is ControlTxEntry.Coalescable -> {
                            if (existing.key == coalescableKey) {
                                existing.payload = payload
                                merged = true
                                break
                            }
                        }
                    }
                }
                if (!merged) {
                    controlTxQueue.addLast(ControlTxEntry.Coalescable(coalescableKey, payload))
                }
            } else {
                controlTxQueue.addLast(ControlTxEntry.Ordered(payload, allowAfterStop, onDispatched))
            }
            scheduleControlTxDrainLocked()
        }
        if (!scheduled) {
            synchronized(controlTxLock) {
                if (onDispatched != null) {
                    val idx = controlTxQueue.indexOfLast { it is ControlTxEntry.Ordered && it.onDispatched === onDispatched }
                    if (idx >= 0) controlTxQueue.removeAt(idx)
                }
            }
            onDispatched?.invoke(false)
        }
        return scheduled
    }

    private val directControlClient: RemoteDesktopUdpClient?
        get() = if (mutableUi.value.udpMediaActive) udpClient else null

    private fun dispatchRealtimeControl(
        payload: JsonObject,
        reliable: Boolean,
        coalescableKey: String? = null,
    ) {
        val isInputPayload = (payload["type"] as? JsonPrimitive)?.contentOrNull == "host.desktop.input"
        val onAcked: (() -> Unit)? = if (reliable && isInputPayload) {
            {
                if (!controlTxClosed.get() && isReady() && mutableUi.value.mouseSwitchState.heldButtons.isNotEmpty()) {
                    lastReliableHeldInputMs = clockMs()
                }
            }
        } else {
            null
        }
        val onFallback: (() -> Unit)? = if (reliable) {
            {
                if (!controlTxClosed.get() && isReady() && sendControlOffMainThread(payload)) {
                    if (isInputPayload && mutableUi.value.mouseSwitchState.heldButtons.isNotEmpty()) {
                        lastReliableHeldInputMs = clockMs()
                    }
                }
            }
        } else {
            null
        }
        val sentViaUdp = directControlClient?.sendDirectControl(
            payload = payload,
            requiresAck = reliable,
            onAcked = onAcked,
            onFallback = onFallback,
        ) == true
        if (!sentViaUdp) {
            val sentOk = sendControlOffMainThread(
                payload = payload,
                coalescableKey = if (!reliable) coalescableKey else null,
            )
            if (sentOk && reliable && isInputPayload && mutableUi.value.mouseSwitchState.heldButtons.isNotEmpty()) {
                lastReliableHeldInputMs = clockMs()
            }
        }
    }

    private val ackCoalescer = RemoteDesktopAckCoalescer(
        scope = ioScope,
        onEmitAck = { sid, seq, decodeMs, reqKeyframe ->
            dispatchRealtimeControl(
                payload = buildHostDesktopFrameAckPayload(
                    sessionId = sid,
                    lastSeq = seq,
                    decodeMs = decodeMs,
                    requestKeyframe = reqKeyframe.takeIf { it },
                ),
                reliable = reqKeyframe,
                coalescableKey = "frame_ack",
            )
        },
    )

    private val decoder = RemoteDesktopDecoder(
        onFrameAck = { sid, seq, decodeMs, reqKeyframe, actuallyDecoded ->
            if (actuallyDecoded) {
                if (mutableUi.value.sessionId == sid) {
                    tryScheduleStageRevealOnMatchingFrame()
                }
                statsTracker.recordFrame()?.let { measuredFps ->
                    mutableUi.update { current ->
                        if (current.sessionId == sid && current.fps != measuredFps) {
                            current.copy(fps = measuredFps)
                        } else {
                            current
                        }
                    }
                }
            }
            ackCoalescer.onFrameDecoded(sid, seq, decodeMs, reqKeyframe)
        },
        onVideoGeometry = { width, height, codec ->
            featureRetryCount = 0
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
            tryScheduleStageRevealOnMatchingFrame()
        },
        onJpegFrame = { bmp ->
            mutableJpegFrame.value = bmp
        },
        onSurfaceBroken = {
            val nextEpoch = ++surfaceEpochCounter
            mutableUi.update { it.copy(surfaceEpoch = nextEpoch) }
        },
    )

    fun attachSurface(surface: Surface?) {
        decoder.attachSurface(surface)
    }

    fun ensureSurfaceAttached(surface: Surface) {
        decoder.ensureSurfaceAttached(surface)
    }

    fun detachSurface(leavingSurface: Surface?) {
        decoder.detachSurface(leavingSurface)
    }

    private val backgroundLifecycleLock = Any()
    private var backgroundStopGeneration = 0L
    private var backgroundStopJob: Job? = null
    private var backgroundSuspendedAtMs = 0L
    private var backgroundGraceLimitMs = 0L
    @Volatile private var backgroundSuspended = false
    @Volatile private var pendingForegroundResumeSid: String? = null
    @Volatile private var pendingForegroundUdpCandidates: List<RemoteDesktopUdpCandidate>? = null
    @Volatile private var pendingResumeConfigureReqId: String? = null

    fun isBackgroundSuspended(): Boolean = backgroundSuspended

    fun expireBackgroundSuspensionLocally() {
        val wasSuspended = synchronized(backgroundLifecycleLock) {
            backgroundStopGeneration += 1L
            backgroundStopJob?.cancel()
            backgroundStopJob = null
            val prev = backgroundSuspended
            backgroundSuspended = false
            backgroundSuspendedAtMs = 0L
            backgroundGraceLimitMs = 0L
            pendingForegroundResumeSid = null
            pendingForegroundUdpCandidates = null
            prev
        }
        if (!wasSuspended) return
        decoder.setBackgroundSuspended(false)
        needsFreshSurfaceOnNextStart = true
        stopSession(sendStop = false, preservePreferences = true, clearDecoderSurface = true)
    }

    private fun dispatchForegroundResumeKeyframeIfVerified(expectedSid: String) {
        if (backgroundSuspended || !isReady() || !isTransportVerified()) return
        synchronized(backgroundLifecycleLock) {
            if (pendingForegroundResumeSid != expectedSid) return
            pendingForegroundResumeSid = null
        }
        val refreshedCands = pendingForegroundUdpCandidates
        pendingForegroundUdpCandidates = null
        val cur = mutableUi.value
        if (cur.sessionId != expectedSid || startDispatchedSessionId != expectedSid) return
        val pendingVp = stageViewportPoints?.takeIf { vp ->
            cur.isStageModeActive && !vp.isEquivalentTo(lastSentStageViewport)
        }
        if (pendingVp != null) {
            stageViewportDebounceJob?.cancel()
            stageViewportDebounceJob = null
        }
        val reqId = "cfg:$expectedSid:${UUID.randomUUID().toString().take(8)}"
        pendingResumeConfigureReqId = reqId
        trackedRequestIds.add(reqId)
        val sent = sendControl(
            buildHostDesktopConfigurePayload(
                sessionId = expectedSid,
                requestId = reqId,
                requestKeyframe = true,
                udpCandidates = refreshedCands?.takeIf { it.isNotEmpty() },
                udpCandidateGeneration = udpGeneration(),
                stageMode = if (pendingVp != null) RemoteDesktopStageMode.Stage else null,
                viewportPoints = pendingVp,
            ),
        )
        if (sent && pendingVp != null) {
            lastSentStageViewport = pendingVp
        }
        if (!sent) {
            pendingResumeConfigureReqId = null
            trackedRequestIds.remove(reqId)
            synchronized(backgroundLifecycleLock) {
                if (mutableUi.value.sessionId == expectedSid && pendingForegroundResumeSid == null) {
                    pendingForegroundResumeSid = expectedSid
                    pendingForegroundUdpCandidates = refreshedCands
                }
            }
        }
    }

    fun onTransportVerified() {
        val pendingSid = pendingForegroundResumeSid
        if (pendingSid != null) {
            scope.launch(ioDispatcher) {
                dispatchForegroundResumeKeyframeIfVerified(pendingSid)
            }
            return
        }
        if (screenOpen && !backgroundSuspended && mutableUi.value.sessionId == null && isReady()) {
            scope.launch(callbackDispatcher) {
                if (screenOpen && !backgroundSuspended && mutableUi.value.sessionId == null && isReady()) {
                    startOrResumeSession()
                }
            }
            return
        }
        flushPendingStageViewportIfNeeded()
    }

    fun onScreenStarted(allowAutoStart: Boolean = true) {
        val nowMs = clockMs()
        val (wasSuspended, graceExpired) = synchronized(backgroundLifecycleLock) {
            backgroundStopGeneration += 1L
            backgroundStopJob?.cancel()
            backgroundStopJob = null
            val prev = backgroundSuspended
            val elapsedMs = if (prev && backgroundSuspendedAtMs > 0L) {
                (nowMs - backgroundSuspendedAtMs).coerceAtLeast(0L)
            } else {
                0L
            }
            val expired = prev && backgroundGraceLimitMs > 0L && elapsedMs >= backgroundGraceLimitMs
            backgroundSuspended = false
            backgroundSuspendedAtMs = 0L
            backgroundGraceLimitMs = 0L
            prev to expired
        }
        if (graceExpired) {
            pendingForegroundResumeSid = null
            pendingForegroundUdpCandidates = null
            decoder.setBackgroundSuspended(false)
            needsFreshSurfaceOnNextStart = true
            stopSession(sendStop = false, preservePreferences = true, clearDecoderSurface = true)
        }
        if (allowAutoStart) {
            screenOpen = true
        }
        featureRetryCount = 0
        if (wasSuspended && !graceExpired) {
            decoder.setBackgroundSuspended(false)
            audioPlayer.setEnabled(mutableUi.value.audioEnabled)
            val resumedSid = mutableUi.value.sessionId
            if (resumedSid != null) {
                synchronized(backgroundLifecycleLock) {
                    pendingForegroundResumeSid = resumedSid
                }
                scope.launch(ioDispatcher) {
                    val refreshedCands = udpClient?.wakeOnForeground()
                    if (!refreshedCands.isNullOrEmpty()) {
                        pendingForegroundUdpCandidates = refreshedCands
                    }
                    dispatchForegroundResumeKeyframeIfVerified(resumedSid)
                }
            }
        }
        val current = mutableUi.value
        if (current.sessionId != null && (current.connecting || current.streaming)) return
        if (allowAutoStart && isReady()) {
            startOrResumeSession()
        }
    }

    fun onScreenBackgrounded(graceMs: Long = BACKGROUND_CONNECTION_GRACE_MS) {
        if (graceMs <= 0L) {
            onScreenStopped()
            return
        }
        if (!hasActiveOrPendingSession()) {
            screenOpen = false
            return
        }
        releaseAllMouseButtons(sendWireEvents = true)
        if (mutableUi.value.micEnabled) {
            setMicEnabled(false)
        }
        audioPlayer.setEnabled(false)
        decoder.setBackgroundSuspended(true)
        val nowMs = clockMs()
        synchronized(backgroundLifecycleLock) {
            val gen = ++backgroundStopGeneration
            backgroundSuspended = true
            backgroundSuspendedAtMs = nowMs
            backgroundGraceLimitMs = graceMs
            pendingForegroundResumeSid = null
            pendingForegroundUdpCandidates = null
            backgroundStopJob?.cancel()
            backgroundStopJob = ioScope.launch {
                delay(graceMs)
                val shouldStop = synchronized(backgroundLifecycleLock) {
                    if (backgroundStopGeneration == gen && backgroundSuspended) {
                        backgroundStopJob = null
                        backgroundSuspended = false
                        backgroundSuspendedAtMs = 0L
                        backgroundGraceLimitMs = 0L
                        true
                    } else {
                        false
                    }
                }
                if (shouldStop) {
                    onScreenStopped()
                }
            }
        }
    }

    fun onScreenStopped() {
        synchronized(backgroundLifecycleLock) {
            backgroundStopGeneration += 1L
            backgroundStopJob?.cancel()
            backgroundStopJob = null
            backgroundSuspended = false
            backgroundSuspendedAtMs = 0L
            backgroundGraceLimitMs = 0L
            pendingForegroundResumeSid = null
            pendingForegroundUdpCandidates = null
            pendingResumeConfigureReqId = null
        }
        stageLauncherOpen = false
        decoder.setBackgroundSuspended(false)
        screenOpen = false
        needsFreshSurfaceOnNextStart = true
        stopSession(sendStop = true, preservePreferences = true, clearDecoderSurface = true)
    }

    fun onScreenExited() {
        userRequestedViewOnly = false
        desiredStagePrivacyCover = false
        onScreenStopped()
    }

    /**
     * ADR-0151 §2.3: Preserves the active Remote Desktop / Stage `sessionId` across transient E2E
     * re-handshakes (`hs_reset`) within the Host's 60-second lease, resuming with a single
     * `host.desktop.configure(requestKeyframe = true)` request once transport is ready in foreground.
     */
    fun onTransportRehandshaking() {
        hostSupportsP2pV2 = null
        notificationsFeatureNegotiated = false
        val sid = mutableUi.value.sessionId ?: return
        if (startDispatchedSessionId != sid) {
            if (!backgroundSuspended) {
                stopSession(sendStop = false, preservePreferences = true, clearDecoderSurface = true)
            } else {
                stopSession(
                    sendStop = false,
                    preservePreferences = true,
                    clearDecoderSurface = true,
                    preserveBackgroundSuspension = true,
                )
            }
            return
        }
        synchronized(backgroundLifecycleLock) {
            pendingForegroundResumeSid = sid
        }
        resetPendingMoveInternal(resetActivity = false)
        heldMouseKeepaliveJob?.cancel()
        heldMouseKeepaliveJob = null
        mutableUi.update { current ->
            if (current.sessionId != sid) {
                current
            } else {
                current.copy(
                    dragLocked = false,
                    mouseSwitchState = StageMouseSwitchState(),
                    stickyModifiers = emptySet(),
                    lockedModifiers = emptySet(),
                )
            }
        }
    }

    fun onConnectionReady() {
        if (backgroundSuspended) {
            return
        }
        val pendingSid = pendingForegroundResumeSid
        if (pendingSid != null && mutableUi.value.sessionId == pendingSid) {
            dispatchForegroundResumeKeyframeIfVerified(pendingSid)
            return
        }
        if (screenOpen && mutableUi.value.sessionId == null) {
            startOrResumeSession()
            return
        }
        flushPendingStageViewportIfNeeded()
    }

    fun onConnectionReset() {
        hostSupportsP2pV2 = null
        synchronized(backgroundLifecycleLock) {
            pendingForegroundResumeSid = null
            pendingForegroundUdpCandidates = null
            pendingResumeConfigureReqId = null
        }
        notificationsFeatureNegotiated = false
        mutableUi.update { current ->
            if (!current.hevcNegotiated && !current.momentumNegotiated) {
                current
            } else {
                current.copy(hevcNegotiated = false, momentumNegotiated = false)
            }
        }
        needsFreshSurfaceOnNextStart = true
        stopSession(sendStop = false, preservePreferences = true, clearDecoderSurface = true)
    }

    fun requestStateRead() {
        if (!isReady()) return
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        sendControlOffMainThread(buildHostDesktopStateReadPayload(requestId = reqId))
    }

    fun startOrResumeSession(resetControlToViewOnly: Boolean = false) {
        if (!isReady()) return
        if (resetControlToViewOnly) {
            userRequestedViewOnly = true
        }
        val forceFreshSurface = needsFreshSurfaceOnNextStart
        if (forceFreshSurface) {
            needsFreshSurfaceOnNextStart = false
            surfaceEpochCounter += 1
        }
        val activeSurfaceEpoch = surfaceEpochCounter
        val sessionId = newRemoteDesktopSessionId()
        val startReqId = connectionRequestId()
        val current = mutableUi.value
        val control = resolveDesiredControl(current.hostState?.policy)
        val audio = current.audioEnabled

        startDispatchedSessionId = null
        pendingResumeConfigureReqId = null
        startRequestId = startReqId
        if (current.isStageSupported) {
            pendingStageModeReqId = startReqId
            pendingStageModeDeadlineMs = clockMs() + 6_000L
        }
        locallyStoppedSessionId = null
        healedControlSessionId = null
        featureRetryJob?.cancel()
        featureRetryJob = null
        closeUdpInternal()
        audioPlayer.setEnabled(audio)
        telemetryJob?.cancel()
        telemetryJob = null
        statsTracker.reset()
        pendingStateReadSentAtMs.clear()
        lastUdpRttAtMs = Long.MIN_VALUE / 2
        ackCoalescer.reset()
        resetPendingMoveInternal(resetActivity = true)
        decoder.resetForSession(sessionId, clearSurface = forceFreshSurface)
        mutableCursor.value = null
        mutableJpegFrame.value = null

        val nextUdp = RemoteDesktopUdpClient(
            scope = scope,
            hostAllowsV2 = hostSupportsP2pV2 != false,
            onUdpActive = {
                mutableUi.update { if (it.sessionId == sessionId) it.copy(udpMediaActive = true) else it }
            },
            onUdpInactive = {
                mutableUi.update {
                    if (it.sessionId == sessionId && (it.udpMediaActive || it.udpPeerIsLan)) {
                        it.copy(udpMediaActive = false, udpPeerIsLan = false)
                    } else {
                        it
                    }
                }
            },
            onUdpPeerUpdated = { isLanPeer ->
                mutableUi.update {
                    if (it.sessionId == sessionId && it.udpPeerIsLan != isLanPeer) {
                        it.copy(udpPeerIsLan = isLanPeer)
                    } else {
                        it
                    }
                }
            },
            enableStunDiscovery = true,
            relayUrl = relayUrlProvider(),
            bindPhysicalSocket = bindPhysicalSocket,
            bindPhysicalIpv6Socket = bindPhysicalIpv6Socket,
            resolveOnPhysicalNetwork = resolveOnPhysicalNetwork,
            isWaitingForKeyframeProvider = { decoder.isAwaitingKeyframe },
            onSrflxUpdated = { cands, natKind, portDelta, generation ->
                if (
                    mutableUi.value.sessionId == sessionId &&
                    startDispatchedSessionId == sessionId &&
                    isReady() &&
                    cands.isNotEmpty()
                ) {
                    val cfgReqId = connectionRequestId()
                    trackedRequestIds.add(cfgReqId)
                    sendControl(
                        buildHostDesktopConfigurePayload(
                            sessionId = sessionId,
                            requestId = cfgReqId,
                            udpCandidates = cands,
                            udpCandidateGeneration = udpGeneration(generation),
                            udpNatKind = natKind.takeIf { it != "unknown" },
                            udpPortDelta = portDelta,
                        ),
                    )
                }
            },
            onMediaFrame = { mediaFrame ->
                if (mutableUi.value.sessionId == sessionId) {
                    if (!mutableUi.value.udpMediaActive) {
                        mutableUi.update {
                            if (it.sessionId == sessionId && !it.udpMediaActive) it.copy(udpMediaActive = true) else it
                        }
                    }
                    decoder.submitFrame(sessionId, mediaFrame)
                }
            },
            onAudioPacket = { audioPacket ->
                val active = mutableUi.value
                if (active.sessionId == sessionId && active.audioEnabled) {
                    audioPlayer.submitPacket(audioPacket)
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
                userRequestedViewOnly = userRequestedViewOnly,
                dragLocked = false,
                mouseSwitchState = StageMouseSwitchState(),
                stickyModifiers = emptySet(),
                lockedModifiers = emptySet(),
                udpMediaActive = false,
                udpPeerIsLan = false,
                surfaceEpoch = activeSurfaceEpoch,
                fps = null,
                rttMs = null,
                endedReason = null,
                error = null,
                clipboardNotice = null,
            )
        }

        telemetryJob = scope.launch(Dispatchers.IO) {
            // Continuous full-session IDR & stuck-reassembly self-healing watchdog (modeled after `remote-control`
            // & `nnDesk` `ViewerIdrRecoveryState`): covers BOTH initial first-paint AND mid-stream lost-IDR /
            // motionless-screen stalls over reliable `ctl`, pausing repeats while an IDR burst is actively arriving!
            launch {
                var lastPliAtMs = 0L
                while (isActive && mutableUi.value.sessionId == sessionId) {
                    delay(180L)
                    if (backgroundSuspended) continue
                    val cur = mutableUi.value
                    if (cur.sessionId != sessionId) break
                    if (startDispatchedSessionId != sessionId || !isReady()) continue
                    if (pendingForegroundResumeSid == sessionId && !isTransportVerified()) continue
                    val rttGuess = (cur.rttMs ?: 45).coerceIn(15, 400)
                    val stuckThresholdMs = maxOf(180L, rttGuess * 2L + 60L)
                    val needsRecoveryIdr =
                        (!cur.streaming && cur.connecting) ||
                            decoder.isAwaitingKeyframe ||
                            (udpClient?.hasStuckIncompleteFrame(stuckThresholdMs) == true)
                    if (!needsRecoveryIdr) continue
                    if (udpClient?.hasActiveKeyframeInProgress() == true) continue
                    val repeatIntervalMs = maxOf(280L, rttGuess * 2L)
                    val nowElapsed = SystemClock.elapsedRealtime()
                    if (nowElapsed - lastPliAtMs < repeatIntervalMs) continue
                    lastPliAtMs = nowElapsed
                    val kfReqId = connectionRequestId()
                    trackedRequestIds.add(kfReqId)
                    sendControl(
                        buildHostDesktopConfigurePayload(
                            sessionId = sessionId,
                            requestId = kfReqId,
                            requestKeyframe = true,
                        ),
                    )
                }
            }
            var tick = 0
            while (isActive && mutableUi.value.sessionId == sessionId) {
                delay(1_000L)
                if (backgroundSuspended) continue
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
                if (tick % 2 == 0 && isReady() && isTransportVerified()) {
                    val refreshedCands = udpClient?.checkNetworkChangeAndReprobe()
                    if (!refreshedCands.isNullOrEmpty()) {
                        val cfgReqId = connectionRequestId()
                        trackedRequestIds.add(cfgReqId)
                        sendControl(
                            buildHostDesktopConfigurePayload(
                                sessionId = sessionId,
                                requestId = cfgReqId,
                                udpCandidates = refreshedCands,
                                udpCandidateGeneration = udpGeneration(),
                            ),
                        )
                    }
                }
                val udpFresh = (SystemClock.elapsedRealtime() - lastUdpRttAtMs) < 5_000L
                if (!udpFresh && tick % 3 == 0 && isReady() && isTransportVerified()) {
                    val pingReqId = connectionRequestId()
                    trackedRequestIds.add(pingReqId)
                    pendingStateReadSentAtMs[pingReqId] = SystemClock.elapsedRealtime()
                    sendControl(buildHostDesktopStateReadPayload(requestId = pingReqId))
                }
            }
        }

        scope.launch(Dispatchers.IO) {
            val (candidates, initNatKind, initPortDelta) = nextUdp.awaitInitialCandidates(140L)
            val latest = mutableUi.value
            if (latest.sessionId != sessionId) return@launch
            val effectiveControl = resolveDesiredControl(latest.hostState?.policy)
            if (latest.controlEnabled != effectiveControl) {
                mutableUi.update {
                    if (it.sessionId == sessionId) {
                        it.copy(
                            controlEnabled = effectiveControl,
                            userRequestedViewOnly = userRequestedViewOnly,
                        )
                    } else {
                        it
                    }
                }
            }
            val effectiveAudio = latest.audioEnabled
            val effectiveQuality = latest.quality
            val effectiveMaxDimension = latest.selectedMaxDimension
            val effectiveMaxFps = latest.selectedMaxFps
            val effectiveDisplayId = latest.selectedDisplayId
            val sendStageFields = latest.isStageSupported
            val effectiveStageMode = if (sendStageFields) latest.stageMode else null
            val effectiveStageViewport = if (sendStageFields && latest.stageMode == RemoteDesktopStageMode.Stage) {
                stageViewportPoints
            } else {
                null
            }
            val effectiveTargetWindowId = if (sendStageFields && latest.stageMode == RemoteDesktopStageMode.Stage) {
                latest.stageTargetWindowId
            } else {
                null
            }
            val effectivePrivacyCover = if (
                sendStageFields &&
                desiredStagePrivacyCover
            ) {
                true
            } else {
                null
            }
            if (effectivePrivacyCover == true) {
                pendingPrivacyCoverReqId = startReqId
                pendingPrivacyCoverDeadlineMs = clockMs() + 6_000L
            } else {
                pendingPrivacyCoverReqId = null
                pendingPrivacyCoverDeadlineMs = 0L
            }
            audioPlayer.setEnabled(effectiveAudio)
            val stateReqId = connectionRequestId()
            startRequestId = startReqId
            if (effectiveStageMode != null) {
                pendingStageModeReqId = startReqId
                pendingStageModeDeadlineMs = clockMs() + 6_000L
            } else {
                pendingStageModeReqId = null
                pendingStageModeDeadlineMs = 0L
            }
            trackedRequestIds.add(stateReqId)
            trackedRequestIds.add(startReqId)
            pendingStateReadSentAtMs[stateReqId] = SystemClock.elapsedRealtime()
            sendControl(buildHostDesktopStateReadPayload(requestId = stateReqId))
            startDispatchedSessionId = sessionId
            lastSentStageViewport = effectiveStageViewport
            val sent = sendControl(
                buildHostDesktopStartPayload(
                    sessionId = sessionId,
                    requestId = startReqId,
                    displayId = effectiveDisplayId,
                    quality = effectiveQuality,
                    maxDimension = effectiveMaxDimension,
                    maxFps = effectiveMaxFps,
                    clientMaxFps = clientDisplayMaxFps,
                    preferredCodecs = if (latest.hevcNegotiated && hardwareHevcDecoderSupportedProvider()) {
                        listOf("hevc", "h264")
                    } else {
                        listOf("h264", "jpeg")
                    },
                    controlEnabled = effectiveControl,
                    audioEnabled = effectiveAudio,
                    udpCandidates = candidates.takeIf { it.isNotEmpty() },
                    udpCandidateGeneration = udpGeneration(),
                    udpNatKind = initNatKind.takeIf { it != "unknown" },
                    udpPortDelta = initPortDelta,
                    stageMode = effectiveStageMode,
                    viewportPoints = effectiveStageViewport,
                    targetWindowId = effectiveTargetWindowId,
                    privacyCover = effectivePrivacyCover,
                ),
            )
            if (!sent) {
                startRequestId = null
                startDispatchedSessionId = null
                closeUdpInternal()
                telemetryJob?.cancel()
                telemetryJob = null
                mutableUi.update {
                    if (it.sessionId == sessionId) it.copy(sessionId = null, connecting = screenOpen) else it
                }
            }
        }
    }

    fun hasActiveOrPendingSession(): Boolean {
        val cur = mutableUi.value
        return screenOpen || cur.sessionId != null || cur.connecting || cur.streaming || startRequestId != null
    }

    fun stopSession(
        sendStop: Boolean = true,
        preservePreferences: Boolean = false,
        clearDecoderSurface: Boolean = false,
        preserveBackgroundSuspension: Boolean = false,
    ) {
        val wasSuspended = synchronized(backgroundLifecycleLock) {
            pendingResumeConfigureReqId = null
            if (preserveBackgroundSuspension) {
                false
            } else {
                backgroundStopGeneration += 1L
                backgroundStopJob?.cancel()
                backgroundStopJob = null
                val prev = backgroundSuspended
                backgroundSuspended = false
                prev
            }
        }
        if (wasSuspended) {
            decoder.setBackgroundSuspended(false)
        }
        releaseAllMouseButtons(sendWireEvents = sendStop)
        if (sendStop && preservePreferences) {
            needsFreshSurfaceOnNextStart = true
        }
        startDispatchedSessionId = null
        startRequestId = null
        healedControlSessionId = null
        featureRetryJob?.cancel()
        featureRetryJob = null
        stageViewportDebounceJob?.cancel()
        stageViewportDebounceJob = null
        clearStageSwitchingJobsAndState()
        clearStageLayoutSettling()
        clearStagePluginContinuousQueues()
        lastSentStageViewport = null
        pendingStageModeReqId = null
        pendingStageModeDeadlineMs = 0L
        pendingPrivacyCoverReqId = null
        pendingPrivacyCoverDeadlineMs = 0L
        pendingMicReqId = null
        pendingMicDeadlineMs = 0L
        micBackend.stop()
        val prevSessionId: String?
        synchronized(lock) {
            if (!preservePreferences) {
                userRequestedViewOnly = false
                userPickedPointerMode = false
                userPickedStageMode = false
                desiredStagePrivacyCover = false
            }
            prevSessionId = mutableUi.value.sessionId
            if (prevSessionId != null) {
                locallyStoppedSessionId = prevSessionId
            }
            mutableUi.update { current ->
                RemoteDesktopUiState(
                    hostState = current.hostState,
                    selectedDisplayId = if (preservePreferences) current.selectedDisplayId else null,
                    quality = if (preservePreferences) current.quality else RemoteDesktopQualityPreset.Auto,
                    selectedMaxDimension = if (preservePreferences) current.selectedMaxDimension else null,
                    selectedMaxFps = if (preservePreferences) current.selectedMaxFps else null,
                    pointerMode = if (preservePreferences) current.pointerMode else if (current.stageNegotiated) RemoteDesktopPointerMode.DirectTouch else RemoteDesktopPointerMode.Trackpad,
                    audioEnabled = if (preservePreferences) current.audioEnabled else true,
                    controlEnabled = resolveDesiredControl(current.hostState?.policy),
                    userRequestedViewOnly = userRequestedViewOnly,
                    surfaceEpoch = surfaceEpochCounter,
                    dragLocked = false,
                    stageNegotiated = current.stageNegotiated,
                    stagePluginsNegotiated = current.stagePluginsNegotiated,
                    hevcNegotiated = current.hevcNegotiated,
                    momentumNegotiated = current.momentumNegotiated,
                    stageMode = if (preservePreferences) current.stageMode else RemoteDesktopStageMode.Stage,
                    stageTargetWindowId = if (preservePreferences) current.stageTargetWindowId else null,
                    stagePrivacyCover = if (preservePreferences) desiredStagePrivacyCover else false,
                    stageLauncher = if (preservePreferences) current.stageLauncher.copy(loading = false) else StageLauncherStateUi(),
                    cachedActiveStageIconBase64 = if (preservePreferences) current.cachedActiveStageIconBase64 else null,
                )
            }
        }
        audioPlayer.stop()
        closeUdpInternal()
        telemetryJob?.cancel()
        telemetryJob = null
        statsTracker.reset()
        pendingStateReadSentAtMs.clear()
        lastUdpRttAtMs = Long.MIN_VALUE / 2
        clearControlTxQueue()
        ackCoalescer.reset()
        resetPendingMoveInternal(resetActivity = true)
        decoder.resetForSession(null, clearSurface = clearDecoderSurface || (sendStop && preservePreferences))
        mutableCursor.value = null
        mutableJpegFrame.value = null
        copySyncReadJob?.cancel()
        copySyncReadJob = null
        pendingClipboardReads.clear()
        pendingClipboardWrites.clear()
        trackedRequestIds.clear()
        cancelFileInput(sendCancel = sendStop && isReady())
        if (sendStop && prevSessionId != null && isReady()) {
            sendControlOffMainThread(buildHostDesktopStopPayload(sessionId = prevSessionId), allowAfterStop = true)
        }
    }

    fun setControlEnabled(enabled: Boolean): Boolean {
        val current = mutableUi.value
        val policy = current.hostState?.policy
        userRequestedViewOnly = !enabled
        if (enabled && policy != null && !policy.allowInput) {
            mutableUi.update {
                it.copy(
                    controlEnabled = false,
                    userRequestedViewOnly = false,
                    clipboardNotice = L10n.tr("电脑端未开启键鼠操控"),
                )
            }
            return false
        }
        if (!enabled) {
            releaseAllMouseButtons(sendWireEvents = true)
            if (current.micEnabled) {
                micBackend.stop()
                pendingMicReqId = null
                pendingMicDeadlineMs = 0L
            }
            resetPendingMoveInternal(resetActivity = false)
            cancelFileInput(sendCancel = isReady())
        }
        mutableUi.update {
            it.copy(
                controlEnabled = enabled,
                userRequestedViewOnly = userRequestedViewOnly,
                micEnabled = if (enabled) it.micEnabled else false,
                micLevel = if (enabled) it.micLevel else 0f,
                dragLocked = if (enabled) it.dragLocked else false,
                mouseSwitchState = if (enabled) it.mouseSwitchState else StageMouseSwitchState(),
                stickyModifiers = if (enabled) it.stickyModifiers else emptySet(),
                lockedModifiers = if (enabled) it.lockedModifiers else emptySet(),
                clipboardNotice = null,
            )
        }
        val sid = current.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            val sendMicOff = !enabled && current.micEnabled && (current.stageNegotiated || current.hostState?.micSupported != null)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    controlEnabled = enabled,
                    micEnabled = if (sendMicOff) false else null,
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
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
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
        mutableUi.update { it.copy(quality = preset, selectedMaxDimension = null, selectedMaxFps = null) }
        val sid = current.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    quality = preset,
                    requestKeyframe = true,
                ),
            )
        }
    }

    fun selectMaxDimension(maxDimension: Int?) {
        val normalized = maxDimension?.coerceIn(320, 4096)
        val current = mutableUi.value
        if (current.selectedMaxDimension == normalized) return
        val keepFps = current.selectedMaxFps
        mutableUi.update {
            it.copy(
                quality = RemoteDesktopQualityPreset.Auto,
                selectedMaxDimension = normalized,
            )
        }
        val sid = current.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    quality = RemoteDesktopQualityPreset.Auto,
                    maxDimension = normalized,
                    maxFps = keepFps,
                    requestKeyframe = true,
                ),
            )
        }
    }

    fun selectMaxFps(maxFps: Int?) {
        val normalized = maxFps?.coerceIn(1, 120)
        val current = mutableUi.value
        if (current.selectedMaxFps == normalized) return
        val keepDimension = current.selectedMaxDimension
        mutableUi.update {
            it.copy(
                quality = RemoteDesktopQualityPreset.Auto,
                selectedMaxFps = normalized,
            )
        }
        val sid = current.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    quality = RemoteDesktopQualityPreset.Auto,
                    maxDimension = keepDimension,
                    maxFps = normalized,
                    requestKeyframe = true,
                ),
            )
        }
    }

    fun setAudioEnabled(enabled: Boolean) {
        val current = mutableUi.value
        if (current.audioEnabled == enabled) return
        mutableUi.update { it.copy(audioEnabled = enabled) }
        audioPlayer.setEnabled(enabled)
        val sid = current.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    audioEnabled = enabled,
                ),
            )
        }
    }

    fun toggleAudio() {
        setAudioEnabled(!mutableUi.value.audioEnabled)
    }

    private fun forwardCapturedMicPacket(orbaBytes: ByteArray) {
        val current = mutableUi.value
        val sid = current.sessionId ?: return
        if (!current.micEnabled || !current.controlEnabled) return
        if (udpClient?.sendMicAudioDatagram(orbaBytes) == true) {
            return
        }
        if (!isReady() || startDispatchedSessionId != sid) return
        val b64 = java.util.Base64.getEncoder().encodeToString(orbaBytes)
        sendControlOffMainThread(
            payload = buildHostDesktopMicFramePayload(sessionId = sid, dataBase64 = b64),
            coalescableKey = "mic_frame",
        )
    }

    fun setMicEnabled(enabled: Boolean): Boolean {
        val current = mutableUi.value
        if (current.micEnabled == enabled) return true
        if (enabled) {
            if (!current.controlEnabled || current.hostState?.policy?.allowInput == false) {
                val msg = L10n.tr("仅查看模式下无法开启电脑麦克风")
                mutableUi.update { it.copy(stageNotice = msg, clipboardNotice = msg) }
                return false
            }
            if (current.hostState != null && current.hostState.micSupported == false) {
                if (isReady()) {
                    val reqId = connectionRequestId()
                    trackedRequestIds.add(reqId)
                    sendControlOffMainThread(buildHostDesktopStateReadPayload(requestId = reqId))
                }
                val msg = L10n.tr("正在重新检测电脑端内置虚拟麦克风…")
                mutableUi.update { it.copy(stageNotice = msg, clipboardNotice = msg) }
                return false
            }
            mutableUi.update { it.copy(micEnabled = true, micLevel = 0f) }
            val started = micBackend.start(
                onOrbaPacket = ::forwardCapturedMicPacket,
                onLevelChanged = { lvl ->
                    mutableUi.update { ui ->
                        if (!ui.micEnabled) {
                            if (ui.micLevel == 0f) ui else ui.copy(micLevel = 0f)
                        } else {
                            ui.copy(micLevel = lvl)
                        }
                    }
                },
                onError = { _ ->
                    micBackend.stop()
                    val errText = L10n.tr("手机麦克风采集异常，已自动关闭")
                    mutableUi.update {
                        it.copy(micEnabled = false, micLevel = 0f, stageNotice = errText, clipboardNotice = errText)
                    }
                },
            )
            if (!started) {
                val msg = L10n.tr("无法启动手机麦克风，请检查录音权限")
                mutableUi.update { it.copy(micEnabled = false, micLevel = 0f, stageNotice = msg, clipboardNotice = msg) }
                return false
            }
        } else {
            micBackend.stop()
            mutableUi.update { it.copy(micEnabled = false, micLevel = 0f) }
        }
        val sid = current.sessionId
        val supportsMicWire = current.stageNegotiated || current.hostState?.micSupported != null
        if (sid != null && startDispatchedSessionId == sid && isReady() && supportsMicWire) {
            val reqId = connectionRequestId()
            pendingMicReqId = reqId
            pendingMicDeadlineMs = clockMs() + 4_000L
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    micEnabled = enabled,
                ),
            )
        }
        return true
    }

    fun toggleMic(): Boolean =
        setMicEnabled(!mutableUi.value.micEnabled)

    private var cameraFrameSeq: Long = 0L

    fun sendCameraH264Frame(
        annexB: ByteArray,
        isKeyframe: Boolean,
        width: Int,
        height: Int,
        rotation: Int,
        facing: String,
    ) {
        val current = mutableUi.value
        val sid = current.sessionId ?: return
        if (!current.cameraEnabled || !current.controlEnabled || !isReady()) return
        if (annexB.isEmpty() || annexB.size > 240_000) return
        val seq = ++cameraFrameSeq
        val orbc = buildOrbcCameraPacket(
            payload = annexB,
            width = width,
            height = height,
            rotation = rotation,
            facing = facing,
            seq = seq,
            isKeyframe = isKeyframe,
            codecCode = 0,
        )
        if (udpClient?.sendCameraVideoPacket(orbc) == true) {
            return
        }
        // Fallback when UDP P2P is inactive (e.g. Relay): send compact H.264 Annex-B over E2EE control.
        val b64 = android.util.Base64.encodeToString(annexB, android.util.Base64.NO_WRAP)
        sendControlOffMainThread(
            payload = buildHostDesktopCameraFramePayload(
                sessionId = sid,
                dataBase64 = b64,
                width = width,
                height = height,
                rotation = rotation,
                facing = facing,
                seq = seq,
                codec = "h264",
                isKeyframe = isKeyframe,
            ),
            coalescableKey = if (isKeyframe) null else "camera_frame",
        )
    }

    fun sendCameraFrame(
        dataBase64: String,
        width: Int,
        height: Int,
        rotation: Int,
        facing: String,
    ) {
        val current = mutableUi.value
        val sid = current.sessionId ?: return
        if (!current.cameraEnabled || !current.controlEnabled || !isReady()) return
        val seq = ++cameraFrameSeq
        sendControlOffMainThread(
            payload = buildHostDesktopCameraFramePayload(
                sessionId = sid,
                dataBase64 = dataBase64,
                width = width,
                height = height,
                rotation = rotation,
                facing = facing,
                seq = seq,
            ),
            coalescableKey = "camera_frame",
        )
    }

    fun setCameraEnabled(enabled: Boolean, facing: String? = null): Boolean {
        val current = mutableUi.value
        val nextFacing = facing ?: current.cameraFacing
        if (enabled && (!current.controlEnabled || current.hostState?.policy?.allowInput == false)) {
            val msg = L10n.tr("仅查看模式下无法开启手机摄像头")
            mutableUi.update { it.copy(stageNotice = msg, clipboardNotice = msg) }
            return false
        }
        mutableUi.update { it.copy(cameraEnabled = enabled, cameraFacing = nextFacing) }
        val sid = current.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    cameraEnabled = enabled,
                    cameraFacing = nextFacing,
                ),
            )
        }
        return true
    }

    fun toggleCamera(): Boolean =
        setCameraEnabled(!mutableUi.value.cameraEnabled)

    fun switchCameraFacing(): Boolean {
        val current = mutableUi.value
        val nextFacing = if (current.cameraFacing == "front") "back" else "front"
        return setCameraEnabled(current.cameraEnabled, nextFacing)
    }

    fun setClipboardSyncEnabled(enabled: Boolean) {
        val current = mutableUi.value
        if (current.clipboardSyncEnabled == enabled) return
        mutableUi.update { it.copy(clipboardSyncEnabled = enabled) }
        val sid = current.sessionId
        if (sid != null && startDispatchedSessionId == sid && isReady()) {
            val reqId = connectionRequestId()
            trackedRequestIds.add(reqId)
            sendControlOffMainThread(
                buildHostDesktopConfigurePayload(
                    sessionId = sid,
                    requestId = reqId,
                    clipboardSyncEnabled = enabled,
                ),
            )
        }
    }

    fun setVoiceCaptureDucking(active: Boolean) {
        audioPlayer.setMutedForVoiceCapture(active)
        micBackend.setPausedForDictation(active)
    }

    fun sendRepeatedKeyPress(key: String, count: Int) {
        val capped = count.coerceIn(0, 4096)
        if (capped <= 0 || key.isBlank()) return
        val events = List(capped) { RemoteDesktopInputEvent.Key(action = "press", key = key) }
        sendInputEvents(events, clearStickyAfter = true)
    }

    private var heldMouseKeepaliveJob: Job? = null

    fun setPointerMode(mode: RemoteDesktopPointerMode) {
        userPickedPointerMode = true
        if (mutableUi.value.pointerMode != mode) {
            releaseMouseButtonsForTargetSwitch()
        }
        mutableUi.update { it.copy(pointerMode = mode) }
    }

    fun setDragLocked(
        locked: Boolean,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ): Boolean = setMouseButtonLatched(
        button = RemoteDesktopMouseButton.Left,
        locked = locked,
        source = StageMousePressSource.Capsule,
        openCapsule = false,
        displayId = displayId,
    )

    fun toggleDragLock(displayId: String? = mutableUi.value.activeDisplay?.id): Boolean =
        setDragLocked(!mutableUi.value.dragLocked, displayId = displayId)

    fun openStageMouseCapsule(
        arming: RemoteDesktopMouseButton? = null,
        latching: Boolean = false,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ) {
        val current = mutableUi.value
        if (!current.controlEnabled) return
        val prev = current.mouseSwitchState
        val next = if (arming == null) {
            prev.copy(capsuleVisible = true)
        } else if (latching) {
            prev.withLatched(arming, locked = true, source = StageMousePressSource.Capsule)
                .copy(capsuleVisible = true)
        } else if (prev.isLatched(arming)) {
            prev.withLatched(arming, locked = false)
                .copy(capsuleVisible = true, armedOneShot = null)
        } else {
            val nextArmed = if (prev.armedOneShot == arming) null else arming
            prev.copy(
                capsuleVisible = true,
                armedOneShot = nextArmed,
                wheelLocked = if (nextArmed != null) false else prev.wheelLocked,
            )
        }
        applyMouseSwitchState(next, sendWireEvents = true, displayId = displayId)
    }

    fun armStageOneShotMouseButton(
        button: RemoteDesktopMouseButton,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ): RemoteDesktopMouseButton? {
        val current = mutableUi.value
        if (!current.controlEnabled) return null
        val prev = current.mouseSwitchState
        if (prev.isLatched(button)) {
            val unlatched = prev.withLatched(button, locked = false)
            val shouldClose = !unlatched.wheelLocked &&
                unlatched.latched.isEmpty() &&
                unlatched.momentary.isEmpty() &&
                unlatched.canvasHeld.isEmpty()
            val next = unlatched.copy(
                capsuleVisible = if (shouldClose) false else unlatched.capsuleVisible,
                armedOneShot = null,
            )
            applyMouseSwitchState(next, sendWireEvents = true, displayId = displayId)
            return null
        }
        val nextArmed = if (prev.armedOneShot == button) null else button
        val shouldClose = nextArmed == null &&
            !prev.wheelLocked &&
            prev.latched.isEmpty() &&
            prev.momentary.isEmpty() &&
            prev.canvasHeld.isEmpty()
        val next = prev.copy(
            capsuleVisible = if (shouldClose) false else prev.capsuleVisible,
            armedOneShot = nextArmed,
            wheelLocked = if (nextArmed != null) false else prev.wheelLocked,
        )
        applyMouseSwitchState(next, sendWireEvents = true, displayId = displayId)
        return nextArmed
    }

    fun toggleStageMouseCapsule(displayId: String? = mutableUi.value.activeDisplay?.id) {
        if (mutableUi.value.mouseSwitchState.capsuleVisible) {
            closeStageMouseCapsule(displayId)
        } else {
            openStageMouseCapsule(displayId = displayId)
        }
    }

    fun setStageWheelLocked(
        locked: Boolean,
        openCapsule: Boolean = true,
    ): Boolean {
        val current = mutableUi.value
        if (locked && (!current.controlEnabled || current.sessionId == null || !isReady())) {
            return false
        }
        val prev = current.mouseSwitchState
        val next = if (locked) {
            prev.copy(
                capsuleVisible = prev.capsuleVisible || openCapsule,
                wheelLocked = true,
                armedOneShot = null,
            )
        } else {
            prev.copy(wheelLocked = false)
        }
        applyMouseSwitchState(next, sendWireEvents = false)
        return next.wheelLocked
    }

    fun toggleStageWheelLocked(): Boolean =
        setStageWheelLocked(!mutableUi.value.mouseSwitchState.wheelLocked, openCapsule = true)

    fun closeStageMouseCapsule(displayId: String? = mutableUi.value.activeDisplay?.id) {
        val prev = mutableUi.value.mouseSwitchState
        val next = prev
            .withoutMomentarySource(StageMousePressSource.Capsule)
            .withoutLatchedSource(StageMousePressSource.Capsule)
            .copy(
                capsuleVisible = false,
                wheelLocked = false,
                armedOneShot = null,
            )
        applyMouseSwitchState(next, sendWireEvents = true, displayId = displayId)
    }

    fun tapStageMouseCapsuleButton(
        button: RemoteDesktopMouseButton,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ) {
        val current = mutableUi.value
        if (!current.controlEnabled) return
        if (current.mouseSwitchState.isLatched(button)) {
            setMouseButtonLatched(button, locked = false, openCapsule = true, displayId = displayId)
            return
        }
        if (button == RemoteDesktopMouseButton.Left) {
            val mods = activeStickyModifierWireNames().takeIf { it.isNotEmpty() }
            sendInputEvents(
                listOf(
                    RemoteDesktopInputEvent.Mouse(
                        action = "click",
                        button = "left",
                        displayId = displayId ?: current.activeDisplay?.id,
                        normX = localCursorNormX.toDouble(),
                        normY = localCursorNormY.toDouble(),
                        modifiers = mods,
                    ),
                ),
                clearStickyAfter = true,
            )
            return
        }
        val prev = current.mouseSwitchState
        val nextArmed = if (prev.armedOneShot == button) null else button
        applyMouseSwitchState(
            prev.copy(
                capsuleVisible = true,
                armedOneShot = nextArmed,
                wheelLocked = if (nextArmed != null) false else prev.wheelLocked,
            ),
            sendWireEvents = true,
            displayId = displayId,
        )
    }

    fun setMouseButtonLatched(
        button: RemoteDesktopMouseButton,
        locked: Boolean,
        source: StageMousePressSource = StageMousePressSource.Capsule,
        openCapsule: Boolean = true,
        normX: Float? = null,
        normY: Float? = null,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ): Boolean {
        val current = mutableUi.value
        if (locked && (!current.controlEnabled || current.sessionId == null || !isReady())) {
            return false
        }
        if (!locked && !current.mouseSwitchState.isLatched(button)) {
            return false
        }
        if (normX != null && normY != null) {
            noteLocalCursorActivity(normX, normY)
        }
        val live = mutableUi.value
        val prev = live.mouseSwitchState
        val next = if (locked) {
            prev.withLatched(button, locked = true, source = source)
                .copy(capsuleVisible = prev.capsuleVisible || openCapsule)
        } else {
            prev.withLatched(button, locked = false)
        }
        applyMouseSwitchState(next, sendWireEvents = true, displayId = displayId)
        return true
    }

    fun setMouseButtonMomentary(
        button: RemoteDesktopMouseButton,
        pressed: Boolean,
        source: StageMousePressSource = StageMousePressSource.Capsule,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ) {
        val current = mutableUi.value
        if (pressed && (!current.controlEnabled || current.sessionId == null || !isReady())) return
        val next = current.mouseSwitchState.withMomentary(
            button = button,
            source = source,
            pressed = pressed,
        )
        applyMouseSwitchState(next, sendWireEvents = true, displayId = displayId)
    }

    fun noteCanvasTouch(
        active: Boolean,
        surface: StagePointerTouchSurface = StagePointerTouchSurface.Canvas,
        beganNewTouch: Boolean = false,
    ) {
        mutableUi.update { current ->
            val prev = current.mouseSwitchState
            val wasSurfaceActive = surface in prev.canvasTouchSources
            val nextSources = if (active) {
                prev.canvasTouchSources + surface
            } else {
                prev.canvasTouchSources - surface
            }
            val nextGen = if (beganNewTouch || (active && !wasSurfaceActive)) {
                prev.canvasTouchGeneration + 1
            } else {
                prev.canvasTouchGeneration
            }
            val next = prev.copy(
                canvasTouchSources = nextSources,
                canvasTouchGeneration = nextGen,
            )
            if (next == prev) current else current.copy(mouseSwitchState = next)
        }
    }

    fun setCanvasHeldButton(
        button: RemoteDesktopMouseButton,
        pressed: Boolean,
        normX: Float? = null,
        normY: Float? = null,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ) {
        val current = mutableUi.value
        if (pressed && (!current.controlEnabled || current.sessionId == null || !isReady())) return
        if (normX != null && normY != null) {
            noteLocalCursorActivity(normX, normY)
        }
        val prev = mutableUi.value.mouseSwitchState
        val next = if (pressed) {
            prev.copy(canvasHeld = prev.canvasHeld + button)
        } else {
            prev.copy(canvasHeld = prev.canvasHeld - button)
        }
        applyMouseSwitchState(next, sendWireEvents = true, displayId = displayId)
    }

    fun consumeArmedOneShotButton(): RemoteDesktopMouseButton? {
        val armed = mutableUi.value.mouseSwitchState.armedOneShot ?: return null
        applyMouseSwitchState(
            mutableUi.value.mouseSwitchState.copy(armedOneShot = null),
            sendWireEvents = false,
        )
        return armed
    }

    fun completeOneShotMouseGestureIfIdle() {
        val prev = mutableUi.value.mouseSwitchState
        if (!prev.wheelLocked &&
            prev.armedOneShot == null &&
            prev.latched.isEmpty() &&
            prev.momentary.isEmpty() &&
            prev.canvasHeld.isEmpty()
        ) {
            applyMouseSwitchState(prev.copy(capsuleVisible = false), sendWireEvents = false)
        }
    }

    fun releaseCanvasHeldButtons(
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ) {
        val prev = mutableUi.value.mouseSwitchState
        if (prev.canvasHeld.isEmpty()) return
        applyMouseSwitchState(
            prev.copy(canvasHeld = emptySet()),
            sendWireEvents = true,
            displayId = displayId,
        )
    }

    fun releaseMouseButtonsForTargetSwitch(
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ) {
        val prev = mutableUi.value.mouseSwitchState
        applyMouseSwitchState(
            prev.copy(
                wheelLocked = false,
                armedOneShot = null,
                latchedSources = emptyMap(),
                momentarySources = emptyMap(),
                canvasHeld = emptySet(),
            ),
            sendWireEvents = true,
            displayId = displayId,
        )
    }

    private fun reconcileMouseHoldForStageTargetTransition(
        previousMode: RemoteDesktopStageMode?,
        previousWindowId: String?,
        nextWindowId: String?,
        nextMode: RemoteDesktopStageMode?,
    ) {
        val sw = mutableUi.value.mouseSwitchState
        if (sw.heldButtons.isEmpty() && sw.armedOneShot == null && !sw.wheelLocked) {
            return
        }
        val exitedStage = previousMode == RemoteDesktopStageMode.Stage &&
            nextMode == RemoteDesktopStageMode.Desktop
        val switchedStageWindow = nextMode == RemoteDesktopStageMode.Stage &&
            previousWindowId != null &&
            previousWindowId != nextWindowId
        if (exitedStage || switchedStageWindow) {
            releaseMouseButtonsForTargetSwitch()
        }
    }

    fun releaseAllMouseButtons(
        sendWireEvents: Boolean,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ) {
        heldMouseKeepaliveJob?.cancel()
        heldMouseKeepaliveJob = null
        applyMouseSwitchState(StageMouseSwitchState(), sendWireEvents = sendWireEvents, displayId = displayId)
    }

    @Volatile private var lastReliableHeldInputMs: Long = Long.MIN_VALUE

    fun activeStickyModifierWireNames(): List<String> =
        mutableUi.value.stickyModifiers.sortedBy { it.ordinal }.map { it.wireName }

    private fun resolveDiscreteClickAgainstHeldButtons(
        button: RemoteDesktopMouseButton,
        normX: Float? = null,
        normY: Float? = null,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ): Boolean {
        val liveSwitch = mutableUi.value.mouseSwitchState
        if (button !in liveSwitch.heldButtons) return false
        flushPendingMouseMove()
        if (liveSwitch.isLatched(button) &&
            !liveSwitch.isMomentary(button) &&
            button !in liveSwitch.canvasHeld
        ) {
            setMouseButtonLatched(
                button = button,
                locked = false,
                openCapsule = liveSwitch.capsuleVisible,
                normX = normX,
                normY = normY,
                displayId = displayId,
            )
        }
        return true
    }

    private fun applyMouseSwitchState(
        next: StageMouseSwitchState,
        sendWireEvents: Boolean,
        displayId: String? = mutableUi.value.activeDisplay?.id,
    ) {
        val current = mutableUi.value
        val prev = current.mouseSwitchState
        if (prev == next && current.dragLocked == next.dragLocked) {
            return
        }
        val prevHeld = prev.heldButtons
        val nextHeld = next.heldButtons
        val newlyPressed = RemoteDesktopMouseButton.pressOrder.filter { it in nextHeld && it !in prevHeld }
        val newlyReleased = RemoteDesktopMouseButton.releaseOrder.filter { it in prevHeld && it !in nextHeld }

        if (sendWireEvents &&
            current.controlEnabled &&
            current.sessionId != null &&
            isReady() &&
            (newlyPressed.isNotEmpty() || newlyReleased.isNotEmpty())
        ) {
            flushPendingMouseMove()
        }

        val postFlushUi = mutableUi.value
        mutableUi.update {
            it.copy(
                mouseSwitchState = next,
                dragLocked = next.dragLocked,
            )
        }
        if (nextHeld.isEmpty()) {
            lastReliableHeldInputMs = Long.MIN_VALUE
        } else if (prevHeld.isEmpty() && lastReliableHeldInputMs == Long.MIN_VALUE) {
            lastReliableHeldInputMs = clockMs()
        }

        val sid = postFlushUi.sessionId
        if (sendWireEvents &&
            postFlushUi.controlEnabled &&
            sid != null &&
            isReady() &&
            (newlyPressed.isNotEmpty() || newlyReleased.isNotEmpty())
        ) {
            val stickyMods = postFlushUi.stickyModifiers.sortedBy { it.ordinal }.map { it.wireName }
            val events = ArrayList<RemoteDesktopInputEvent>(newlyPressed.size + newlyReleased.size)
            val effectiveDisplayId = displayId ?: postFlushUi.activeDisplay?.id
            for (btn in newlyPressed) {
                events.add(
                    RemoteDesktopInputEvent.Mouse(
                        action = "down",
                        button = btn.wireName,
                        displayId = effectiveDisplayId,
                        normX = localCursorNormX.toDouble(),
                        normY = localCursorNormY.toDouble(),
                        modifiers = stickyMods,
                        includeEmptyModifiers = true,
                    ),
                )
            }
            for (btn in newlyReleased) {
                events.add(
                    RemoteDesktopInputEvent.Mouse(
                        action = "up",
                        button = btn.wireName,
                        displayId = effectiveDisplayId,
                        normX = localCursorNormX.toDouble(),
                        normY = localCursorNormY.toDouble(),
                        modifiers = stickyMods,
                        includeEmptyModifiers = true,
                    ),
                )
            }
            lastLocalPointerActivityMs = clockMs()
            dispatchRealtimeControl(
                payload = buildHostDesktopInputPayload(sessionId = sid, events = events),
                reliable = true,
                coalescableKey = null,
            )
            if (nextHeld.isEmpty() && mutableUi.value.stickyModifiers.isNotEmpty()) {
                clearStickyModifiers()
            }
        }

        syncHeldMouseKeepaliveJob()
    }

    internal fun sendHeldMouseLeaseKeepaliveIfDue(
        nowMs: Long = clockMs(),
        leaseIntervalMs: Long = HELD_MOUSE_LEASE_RENEW_INTERVAL_MS,
    ): Boolean {
        val snap = mutableUi.value
        val sid = snap.sessionId ?: return false
        if (snap.mouseSwitchState.heldButtons.isEmpty() || !snap.controlEnabled || !isReady()) {
            return false
        }
        val last = lastReliableHeldInputMs
        if (last != Long.MIN_VALUE && nowMs - last < leaseIntervalMs) {
            return false
        }
        val mods = snap.stickyModifiers.sortedBy { it.ordinal }.map { it.wireName }
        val ev = RemoteDesktopInputEvent.Mouse(
            action = "move",
            displayId = snap.activeDisplay?.id,
            normX = localCursorNormX.toDouble(),
            normY = localCursorNormY.toDouble(),
            modifiers = mods,
            includeEmptyModifiers = true,
        )
        val payload = buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev))
        val sentOk = sendControlOffMainThread(payload)
        if (sentOk) {
            lastReliableHeldInputMs = nowMs
        }
        return sentOk
    }

    private fun syncHeldMouseKeepaliveJob() {
        val ui = mutableUi.value
        if (ui.mouseSwitchState.heldButtons.isEmpty() || !ui.controlEnabled || ui.sessionId == null) {
            heldMouseKeepaliveJob?.cancel()
            heldMouseKeepaliveJob = null
            return
        }
        if (heldMouseKeepaliveJob?.isActive == true) return
        heldMouseKeepaliveJob = ioScope.launch {
            while (isActive) {
                val snap = mutableUi.value
                if (snap.mouseSwitchState.heldButtons.isEmpty() || !snap.controlEnabled || snap.sessionId == null || !isReady()) {
                    break
                }
                val last = lastReliableHeldInputMs
                val elapsed = if (last == Long.MIN_VALUE) {
                    HELD_MOUSE_LEASE_RENEW_INTERVAL_MS
                } else {
                    (clockMs() - last).coerceAtLeast(0L)
                }
                val remaining = HELD_MOUSE_LEASE_RENEW_INTERVAL_MS - elapsed
                if (remaining > 50L) {
                    delay(remaining.coerceAtLeast(100L))
                }
                if (!sendHeldMouseLeaseKeepaliveIfDue()) {
                    delay(250L)
                }
            }
        }
    }

    private fun syncLiveHeldMouseModifiersOnChange() {
        val snap = mutableUi.value
        val sid = snap.sessionId ?: return
        if (!snap.controlEnabled || !isReady() || snap.mouseSwitchState.heldButtons.isEmpty()) return
        lastLocalPointerActivityMs = clockMs()
        val mods = snap.stickyModifiers.sortedBy { it.ordinal }.map { it.wireName }
        val ev = RemoteDesktopInputEvent.Mouse(
            action = "move",
            displayId = snap.activeDisplay?.id,
            normX = localCursorNormX.toDouble(),
            normY = localCursorNormY.toDouble(),
            modifiers = mods,
            includeEmptyModifiers = true,
        )
        dispatchRealtimeControl(
            payload = buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev)),
            reliable = true,
        )
    }

    fun toggleStickyModifier(modifier: RemoteDesktopModifier) {
        if (mutableUi.value.mouseSwitchState.heldButtons.isNotEmpty()) {
            flushPendingMouseMove()
        }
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
        syncLiveHeldMouseModifiersOnChange()
    }

    fun toggleLockModifier(modifier: RemoteDesktopModifier) {
        if (mutableUi.value.mouseSwitchState.heldButtons.isNotEmpty()) {
            flushPendingMouseMove()
        }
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
        syncLiveHeldMouseModifiersOnChange()
    }

    fun clearStickyModifiers() {
        val before = mutableUi.value
        val remaining = before.stickyModifiers.intersect(before.lockedModifiers)
        if (before.stickyModifiers == remaining) return
        if (before.mouseSwitchState.heldButtons.isNotEmpty()) {
            flushPendingMouseMove()
        }
        mutableUi.update { current ->
            val rem = current.stickyModifiers.intersect(current.lockedModifiers)
            if (current.stickyModifiers == rem) current else current.copy(stickyModifiers = rem)
        }
        syncLiveHeldMouseModifiersOnChange()
    }

    fun clearAllModifiers() {
        val before = mutableUi.value
        if (before.stickyModifiers.isEmpty() && before.lockedModifiers.isEmpty()) return
        if (before.mouseSwitchState.heldButtons.isNotEmpty()) {
            flushPendingMouseMove()
        }
        mutableUi.update { current ->
            if (current.stickyModifiers.isEmpty() && current.lockedModifiers.isEmpty()) {
                current
            } else {
                current.copy(stickyModifiers = emptySet(), lockedModifiers = emptySet())
            }
        }
        syncLiveHeldMouseModifiersOnChange()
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
            touchMoveFlushJob?.cancel()
            touchMoveFlushJob = null
            pendingTouchMove = null
            lastTouchMoveSentMs = -1_000L
        }
        dropPendingCoalescableControls("mouse_move", "touch_move")
        if (resetActivity) {
            lastLocalPointerActivityMs = Long.MIN_VALUE
        }
    }

    private fun activeHeldMoveModifiers(
        state: RemoteDesktopUiState = mutableUi.value,
    ): Pair<List<String>?, Boolean> =
        if (state.mouseSwitchState.heldButtons.isNotEmpty()) {
            state.stickyModifiers.sortedBy { it.ordinal }.map { it.wireName } to true
        } else {
            null to false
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
                modifiers = pending.modifiers,
                includeEmptyModifiers = pending.includeEmptyModifiers,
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
        val (moveMods, includeEmpty) = activeHeldMoveModifiers(current)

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
                modifiers = moveMods,
                includeEmptyModifiers = includeEmpty,
            )
            val now = clockMs()
            val elapsed = now - lastMoveSentMs
            val moveIntervalMs = if (directControlClient?.canSendDirectControl() == true) {
                REMOTE_DESKTOP_UDP_DIRECT_MOVE_INTERVAL_MS
            } else {
                REMOTE_DESKTOP_MOVE_INTERVAL_MS
            }
            if (elapsed >= moveIntervalMs) {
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
                    modifiers = merged.modifiers,
                    includeEmptyModifiers = merged.includeEmptyModifiers,
                )
            } else {
                pendingMove = merged
                if (moveFlushJob?.isActive != true) {
                    val waitMs = (moveIntervalMs - elapsed).coerceIn(1L, moveIntervalMs)
                    moveFlushJob = ioScope.launch {
                        delay(waitMs)
                        flushPendingMouseMove()
                    }
                }
            }
        }

        immediateEvent?.let { ev ->
            dispatchRealtimeControl(
                payload = buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev)),
                reliable = false,
                coalescableKey = "mouse_move",
            )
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
                modifiers = pending.modifiers,
                includeEmptyModifiers = pending.includeEmptyModifiers,
            )
        }
        if (ev != null && sid != null && current.controlEnabled && isReady()) {
            dispatchRealtimeControl(
                payload = buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev)),
                reliable = false,
                coalescableKey = "mouse_move",
            )
        }
    }

    fun sendWheelScroll(
        deltaX: Double,
        deltaY: Double,
        scrollPhase: String? = null,
        normX: Float? = null,
        normY: Float? = null,
        displayId: String? = mutableUi.value.activeDisplay?.id,
        velocityX: Double? = null,
        velocityY: Double? = null,
    ) {
        val current = mutableUi.value
        if (!current.controlEnabled || current.sessionId == null || !isReady()) return
        val clampedX = if (deltaX.isFinite()) deltaX.coerceIn(-2400.0, 2400.0) else 0.0
        val clampedY = if (deltaY.isFinite()) deltaY.coerceIn(-2400.0, 2400.0) else 0.0
        val isLifecyclePhase = scrollPhase == "began" || scrollPhase == "ended" || scrollPhase == "cancelled"
        if (!isLifecyclePhase && kotlin.math.abs(clampedX) < 0.25 && kotlin.math.abs(clampedY) < 0.25) {
            return
        }
        val targetX = (normX ?: localCursorNormX).coerceIn(0f, 1000f)
        val targetY = (normY ?: localCursorNormY).coerceIn(0f, 1000f)
        val mods = activeStickyModifierWireNames().takeIf { it.isNotEmpty() }
        val sendVelX = velocityX.takeIf { current.momentumNegotiated && scrollPhase == "ended" }
        val sendVelY = velocityY.takeIf { current.momentumNegotiated && scrollPhase == "ended" }
        sendInputEvents(
            listOf(
                RemoteDesktopInputEvent.Mouse(
                    action = "scroll",
                    displayId = displayId ?: current.activeDisplay?.id,
                    normX = targetX.toDouble(),
                    normY = targetY.toDouble(),
                    scrollX = clampedX,
                    scrollY = clampedY,
                    scrollPhase = scrollPhase,
                    modifiers = mods,
                    velocityX = sendVelX,
                    velocityY = sendVelY,
                ),
            ),
            clearStickyAfter = false,
        )
    }

    fun sendInputEvents(events: List<RemoteDesktopInputEvent>, clearStickyAfter: Boolean = false) {
        val current = mutableUi.value
        val sid = current.sessionId ?: return
        if (!current.controlEnabled || events.isEmpty() || !isReady()) return

        val filteredEvents = ArrayList<RemoteDesktopInputEvent>(events.size)
        for (ev in events) {
            if (ev is RemoteDesktopInputEvent.Mouse &&
                (ev.action == "click" || ev.action == "double_click")
            ) {
                val parsed = RemoteDesktopMouseButton.fromWireName(ev.button ?: "left")
                if (parsed != null &&
                    resolveDiscreteClickAgainstHeldButtons(
                        button = parsed,
                        normX = ev.normX?.toFloat(),
                        normY = ev.normY?.toFloat(),
                        displayId = ev.displayId ?: mutableUi.value.activeDisplay?.id,
                    )
                ) {
                    continue
                }
            }
            filteredEvents.add(ev)
        }
        if (filteredEvents.isEmpty()) return

        val queuedMove = takePendingMouseMove()
        val firstEvent = filteredEvents.first()
        val firstCarriesPosition = firstEvent is RemoteDesktopInputEvent.Mouse &&
            firstEvent.normX != null &&
            firstEvent.normY != null

        filteredEvents.asReversed()
            .firstOrNull { it is RemoteDesktopInputEvent.Mouse && it.normX != null && it.normY != null }
            ?.let { lastMouse ->
                val m = lastMouse as RemoteDesktopInputEvent.Mouse
                noteLocalCursorActivity(m.normX!!.toFloat(), m.normY!!.toFloat())
            }

        val effectiveEvents = if (queuedMove != null && !firstCarriesPosition) {
            synchronized(moveLock) { lastMoveSentMs = clockMs() }
            ArrayList<RemoteDesktopInputEvent>(filteredEvents.size + 1).apply {
                add(queuedMove)
                addAll(filteredEvents)
            }
        } else {
            filteredEvents
        }

        var index = 0
        while (index < effectiveEvents.size) {
            val batch = effectiveEvents.subList(index, minOf(index + 32, effectiveEvents.size))
            val allMoves = batch.all { it is RemoteDesktopInputEvent.Mouse && it.action == "move" }
            val allStreamingMotion = batch.all { ev ->
                ev is RemoteDesktopInputEvent.Mouse && (
                    ev.action == "move" || (
                        ev.action == "scroll" &&
                            ev.scrollPhase != "began" &&
                            ev.scrollPhase != "ended" &&
                            ev.scrollPhase != "cancelled"
                    )
                )
            }
            dispatchRealtimeControl(
                payload = buildHostDesktopInputPayload(sessionId = sid, events = batch),
                reliable = !allStreamingMotion,
                coalescableKey = if (allMoves) "mouse_move" else null,
            )
            index += 32
        }
        if (clearStickyAfter &&
            mutableUi.value.mouseSwitchState.heldButtons.isEmpty() &&
            mutableUi.value.stickyModifiers.isNotEmpty()
        ) {
            clearStickyModifiers()
        }
    }

    private fun flushPendingTouchMove() {
        synchronized(moveLock) {
            touchMoveFlushJob?.cancel()
            touchMoveFlushJob = null
            val pending = pendingTouchMove ?: return
            pendingTouchMove = null
            val current = mutableUi.value
            val sid = current.sessionId ?: return
            if (!current.controlEnabled || !isReady()) return
            lastTouchMoveSentMs = clockMs()
            val ev = RemoteDesktopInputEvent.Touch(
                action = "move",
                displayId = pending.displayId,
                touches = pending.touches,
            )
            dispatchRealtimeControl(
                payload = buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev)),
                reliable = false,
                coalescableKey = "touch_move",
            )
        }
    }

    fun sendTouchInput(
        action: String,
        touches: List<RemoteDesktopTouchPoint>,
        displayId: String? = null,
    ) {
        val current = mutableUi.value
        val sid = current.sessionId ?: return
        if (!current.controlEnabled || touches.isEmpty() || !isReady()) return
        val capped = touches.take(10)
        capped.firstOrNull()?.let { first ->
            noteLocalCursorActivity(first.normX.toFloat(), first.normY.toFloat())
        }
        if (action == "move") {
            synchronized(moveLock) {
                val now = clockMs()
                val elapsed = now - lastTouchMoveSentMs
                val intervalMs = if (directControlClient?.canSendDirectControl() == true) 8L else 12L
                if (elapsed >= intervalMs) {
                    pendingTouchMove = null
                    touchMoveFlushJob?.cancel()
                    touchMoveFlushJob = null
                    lastTouchMoveSentMs = now
                    val ev = RemoteDesktopInputEvent.Touch(
                        action = "move",
                        displayId = displayId,
                        touches = capped,
                    )
                    dispatchRealtimeControl(
                        payload = buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev)),
                        reliable = false,
                        coalescableKey = "touch_move",
                    )
                } else {
                    pendingTouchMove = PendingTouchMove(displayId = displayId, touches = capped)
                    if (touchMoveFlushJob?.isActive != true) {
                        val waitMs = (intervalMs - elapsed).coerceIn(1L, intervalMs)
                        touchMoveFlushJob = ioScope.launch {
                            delay(waitMs)
                            flushPendingTouchMove()
                        }
                    }
                }
            }
            return
        }

        synchronized(moveLock) {
            touchMoveFlushJob?.cancel()
            touchMoveFlushJob = null
            val pending = pendingTouchMove
            pendingTouchMove = null
            if (action == "cancel") {
                dropPendingCoalescableControls("touch_move", trailingOnly = true)
            } else if (pending != null) {
                val survivingMoves = if (action == "up") {
                    pending.touches.filter { pt -> capped.none { it.id == pt.id } }
                } else {
                    pending.touches
                }
                if (survivingMoves.isNotEmpty()) {
                    lastTouchMoveSentMs = clockMs()
                    val moveEv = RemoteDesktopInputEvent.Touch(
                        action = "move",
                        displayId = pending.displayId,
                        touches = survivingMoves,
                    )
                    dispatchRealtimeControl(
                        payload = buildHostDesktopInputPayload(sessionId = sid, events = listOf(moveEv)),
                        reliable = false,
                        coalescableKey = "touch_move",
                    )
                } else {
                    dropPendingCoalescableControls("touch_move", trailingOnly = true)
                }
            }
            val ev = RemoteDesktopInputEvent.Touch(
                action = action,
                displayId = displayId,
                touches = capped,
            )
            dispatchRealtimeControl(
                payload = buildHostDesktopInputPayload(sessionId = sid, events = listOf(ev)),
                reliable = true,
                coalescableKey = null,
            )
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

    fun primaryShortcutModifier(): RemoteDesktopModifier =
        if ((mutableUi.value.hostState?.platform ?: "darwin") == "darwin") {
            RemoteDesktopModifier.Meta
        } else {
            RemoteDesktopModifier.Ctrl
        }

    fun sendShortcut(shortcut: RemoteDesktopShortcutItem) {
        sendKeyPress(
            key = shortcut.key,
            extraModifiers = shortcut.modifiers,
            consumeSticky = false,
        )
    }

    /**
     * Dispatches primary Copy (`Cmd+C` on macOS, `Ctrl+C` on Windows/Linux), waits briefly for the
     * focused remote app to commit its selection into the Host OS pasteboard, and reads back the
     * Host clipboard text so the mobile caller can write it directly to the phone's system clipboard.
     */
    fun copyRemoteSelectionAndRead(
        delayBeforeReadMs: Long = 110L,
        onResult: (Result<String>) -> Unit,
    ) {
        val current = mutableUi.value
        val sid = current.sessionId
        if (sid == null || !isReady() || !current.controlEnabled) {
            onResult(Result.failure(IllegalStateException(L10n.tr("请先开启操控模式"))))
            return
        }
        sendKeyPress(
            key = "c",
            extraModifiers = listOf(primaryShortcutModifier()),
            consumeSticky = false,
        )
        copySyncReadJob?.cancel()
        val safeDelayMs = delayBeforeReadMs.coerceIn(0L, 1_000L)
        if (safeDelayMs == 0L) {
            readRemoteClipboard(onResult)
        } else {
            copySyncReadJob = scope.launch {
                delay(safeDelayMs)
                readRemoteClipboard(onResult)
            }
        }
    }

    /**
     * Writes `text` from the phone's clipboard to the Host OS pasteboard and dispatches primary
     * Paste (`Cmd+V` / `Ctrl+V`) strictly after `host.desktop.clipboard.result` confirms completion.
     */
    fun writeRemoteClipboardAndPaste(
        text: String,
        onResult: (Result<Unit>) -> Unit,
    ) {
        writeRemoteClipboard(text) { res ->
            if (res.isSuccess) {
                sendKeyPress(
                    key = "v",
                    extraModifiers = listOf(primaryShortcutModifier()),
                    consumeSticky = false,
                )
            }
            onResult(res)
        }
    }

    fun sendUnicodeText(text: String) {
        val chunks = chunkUnicodeTextEvents(text)
        if (chunks.isEmpty()) return
        sendInputEvents(chunks, clearStickyAfter = true)
    }

    /**
     * Streams committed IME / soft-keyboard text directly into the remote screen without any
     * staging input box: respects latched sticky/locked modifiers (Ctrl/Alt/Meta/Shift + single ASCII key),
     * maps an explicit Return key (`"\n"`) to a live `Enter` key press, and delivers multi-character
     * payloads containing `'\n'` (such as IME clipboard pastes) via native Paste (`Cmd+V` / `Ctrl+V`)
     * so trailing or internal newlines never fire accidental form/chat/terminal `Enter` submissions.
     */
    fun handleDirectKeyboardText(text: String) {
        if (text.isEmpty()) return
        val current = mutableUi.value
        if (!current.controlEnabled || current.sessionId == null || !isReady()) return

        if (current.stickyModifiers.isNotEmpty() && text.length == 1) {
            val ch = text[0]
            val nonShift = current.stickyModifiers.any { it != RemoteDesktopModifier.Shift }
            if (ch == ' ' && nonShift) {
                sendKeyPress("Space", consumeSticky = true)
                return
            }
            if (ch.code in 0x21..0x7E) {
                if (nonShift || ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9') {
                    sendKeyPress(ch.lowercaseChar().toString(), consumeSticky = true)
                    return
                }
            }
        }

        val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
        if (normalized == "\n") {
            sendKeyPress("Enter", consumeSticky = true)
            return
        }
        if ('\n' !in normalized) {
            sendUnicodeText(normalized)
            return
        }
        if (current.mouseSwitchState.heldButtons.isEmpty() && current.stickyModifiers.isNotEmpty()) {
            clearStickyModifiers()
        }
        writeRemoteClipboardAndPaste(normalized) {}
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

    fun cancelFileInput(sendCancel: Boolean = true) {
        val currentUpload = activeFileUpload
        activeFileUpload = null
        fileInputBatchJob?.cancel()
        fileInputBatchJob = null
        if (currentUpload != null) {
            if (!currentUpload.result.isCompleted) {
                currentUpload.result.complete(Result.failure(java.util.concurrent.CancellationException(L10n.tr("已取消输入文件"))))
            }
            val uid = currentUpload.uploadId
            if (sendCancel && uid != null && isReady()) {
                sendControl(buildJsonObject {
                    put("type", "file.upload.cancel")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("uploadId", uid)
                })
            }
        }
        mutableUi.update {
            if (!it.fileInputBusy && it.fileInputLabel == null && it.fileInputProgress == null) it
            else it.copy(fileInputBusy = false, fileInputLabel = null, fileInputProgress = null)
        }
    }

    fun writeRemoteFilesClipboard(
        paths: List<String>,
        paste: Boolean = true,
        pasteMode: String = "auto",
        onResult: (Result<Unit>) -> Unit,
    ) {
        val current = mutableUi.value
        val sid = current.sessionId
        if (sid == null || !isReady() || !current.controlEnabled) {
            onResult(Result.failure(IllegalStateException(L10n.tr("请先开启操控模式"))))
            return
        }
        val cleanPaths = paths.filter { it.isNotBlank() }.take(16)
        if (cleanPaths.isEmpty()) {
            onResult(Result.failure(IllegalArgumentException(L10n.tr("文件输入失败"))))
            return
        }
        val reqId = connectionRequestId()
        trackedRequestIds.add(reqId)
        pendingClipboardWrites[reqId] = onResult
        mutableUi.update { it.copy(clipboardBusy = true, clipboardNotice = null) }
        val sent = sendControl(
            buildHostDesktopClipboardPayload(
                sessionId = sid,
                action = "write_files",
                paths = cleanPaths,
                paste = paste,
                pasteMode = pasteMode,
                requestId = reqId,
            ),
        )
        if (!sent) {
            pendingClipboardWrites.remove(reqId)
            trackedRequestIds.remove(reqId)
            mutableUi.update { it.copy(clipboardBusy = false) }
            onResult(Result.failure(IllegalStateException(L10n.tr("文件输入失败"))))
        }
    }

    private fun sanitizeDesktopWireFileName(raw: String): String {
        val cleaned = raw
            .replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1F\\x7F]"), "_")
            .trim()
            .trimEnd('.', ' ')
            .let { if (it.isBlank() || it == "." || it == "..") "orbis-input.dat" else it }
        if (cleaned.toByteArray(Charsets.UTF_8).size <= 200) return cleaned
        val dot = cleaned.lastIndexOf('.')
        val suffix = if (dot > 0) {
            val cand = cleaned.substring(dot)
            if (cand.toByteArray(Charsets.UTF_8).size <= 32) cand else ""
        } else {
            ""
        }
        val stemSrc = if (suffix.isNotEmpty()) cleaned.substring(0, cleaned.length - suffix.length) else cleaned
        val suffixBytes = suffix.toByteArray(Charsets.UTF_8).size
        val sb = StringBuilder()
        var usedBytes = 0
        for (ch in stemSrc) {
            val cb = ch.toString().toByteArray(Charsets.UTF_8).size
            if (usedBytes + cb + suffixBytes > 200) break
            sb.append(ch)
            usedBytes += cb
        }
        val finalStem = if (sb.isEmpty()) "file" else sb.toString()
        return finalStem + suffix
    }

    private fun computeSha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered(64 * 1024).use { stream ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val got = stream.read(buf)
                if (got <= 0) break
                digest.update(buf, 0, got)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun sendFilesToRemoteInput(
        files: List<RemoteDesktopStagedInputFile>,
        pasteMode: String = "auto",
        onResult: (Result<List<String>>) -> Unit,
    ) {
        val cleanupStaged = {
            for (item in files) {
                if (item.deleteAfterUpload) {
                    runCatching { item.file.delete() }
                }
            }
        }
        val current = mutableUi.value
        val policyBlocksInput = current.hostState?.policy?.allowInput == false
        if (userRequestedViewOnly || policyBlocksInput || (!screenOpen && (current.sessionId == null || !isReady() || !current.controlEnabled))) {
            scope.launch(ioDispatcher) { cleanupStaged() }
            onResult(Result.failure(IllegalStateException(L10n.tr("请先开启操控模式"))))
            return
        }
        if (!screenOpen && !current.controlEnabled) {
            scope.launch(ioDispatcher) { cleanupStaged() }
            onResult(Result.failure(IllegalStateException(L10n.tr("请先开启操控模式"))))
            return
        }
        val bounded = files.take(16)
        if (bounded.isEmpty()) {
            onResult(Result.failure(IllegalArgumentException(L10n.tr("文件输入失败"))))
            return
        }
        if (current.fileInputBusy) {
            cancelFileInput(sendCancel = true)
        }

        mutableUi.update {
            it.copy(
                fileInputBusy = true,
                fileInputLabel = bounded.first().displayName,
                fileInputProgress = 0f,
                error = null,
            )
        }

        val job = scope.launch(ioDispatcher) {
            val verifiedPaths = ArrayList<String>(bounded.size)
            try {
                var sid = mutableUi.value.sessionId
                if (sid == null || !isReady() || !mutableUi.value.controlEnabled) {
                    val waitDeadline = System.currentTimeMillis() + 12_000L
                    while (isActive && System.currentTimeMillis() < waitDeadline) {
                        if (userRequestedViewOnly || mutableUi.value.hostState?.policy?.allowInput == false) {
                            throw IllegalStateException(L10n.tr("请先开启操控模式"))
                        }
                        if (isReady() && mutableUi.value.sessionId == null && screenOpen) {
                            startOrResumeSession()
                        }
                        val live = mutableUi.value
                        if (isReady() && live.sessionId != null && live.controlEnabled) {
                            sid = live.sessionId
                            break
                        }
                        delay(100L)
                    }
                }
                if (sid == null || !isReady() || !mutableUi.value.controlEnabled) {
                    throw IllegalStateException(L10n.tr("请先开启操控模式"))
                }
                data class PreparedItem(
                    val staged: RemoteDesktopStagedInputFile,
                    val size: Long,
                    val sha256: String,
                )
                val prepared = ArrayList<PreparedItem>(bounded.size)
                var totalBytes = 0L
                for (item in bounded) {
                    if (!item.file.isFile) {
                        throw IllegalStateException(L10n.tr("文件输入失败"))
                    }
                    val size = item.file.length()
                    if (size <= 0L || size > 100L * 1024L * 1024L) {
                        throw IllegalStateException(
                            if (size > 100L * 1024L * 1024L) L10n.tr("文件超过 100 MB 上限")
                            else L10n.tr("文件输入失败"),
                        )
                    }
                    val sha = computeSha256Hex(item.file)
                    prepared.add(PreparedItem(item, size, sha))
                    totalBytes += size
                }

                var completedBytes = 0L
                for (entry in prepared) {
                    val liveUi = mutableUi.value
                    if (!isActive || liveUi.sessionId != sid || !liveUi.controlEnabled || !isReady()) {
                        throw IllegalStateException(L10n.tr("远程桌面未连接"))
                    }
                    val safeWireName = sanitizeDesktopWireFileName(entry.staged.displayName)
                    val reqId = "host-desktop:upload:" + UUID.randomUUID().toString()
                    val upload = ActiveDesktopFileUpload(
                        requestId = reqId,
                        file = entry.staged.file,
                        displayName = safeWireName,
                        size = entry.size,
                        sha256 = entry.sha256,
                        priorBatchBytes = completedBytes,
                        totalBatchBytes = totalBytes.coerceAtLeast(1L),
                    )
                    activeFileUpload = upload
                    mutableUi.update {
                        it.copy(
                            fileInputBusy = true,
                            fileInputLabel = safeWireName,
                            fileInputProgress = (completedBytes.toFloat() / totalBytes.coerceAtLeast(1L).toFloat()).coerceIn(0f, 0.99f),
                        )
                    }
                    val targetDir = mutableUi.value.hostState?.uploadDirectory?.takeIf { it.isNotBlank() }
                        ?: "/orbis-desktop-uploads"
                    val sent = sendControl(buildJsonObject {
                        put("type", "file.upload.init")
                        put("protocolVersion", PROTOCOL_VERSION)
                        put("requestId", reqId)
                        put("runtimeId", REMOTE_DESKTOP_BINARY_RUNTIME_ID)
                        put("directory", targetDir)
                        put("fileName", safeWireName)
                        put("size", entry.size)
                        put("sha256", entry.sha256)
                        entry.staged.mimeType?.takeIf { it.isNotBlank() }?.let { put("mimeType", it) }
                    })
                    if (!sent) {
                        throw IllegalStateException(L10n.tr("文件输入失败"))
                    }

                    var uploadedPath: String? = null
                    while (isActive) {
                        if (System.currentTimeMillis() - upload.lastActivityMs > 45_000L) {
                            upload.uploadId?.let { uid ->
                                sendControl(buildJsonObject {
                                    put("type", "file.upload.cancel")
                                    put("protocolVersion", PROTOCOL_VERSION)
                                    put("uploadId", uid)
                                })
                            }
                            throw IllegalStateException(L10n.tr("文件输入失败"))
                        }
                        val settled = withTimeoutOrNull(250L) { upload.result.await() }
                        if (settled != null) {
                            uploadedPath = settled.getOrThrow()
                            break
                        }
                    }
                    val finalPath = uploadedPath ?: throw IllegalStateException(L10n.tr("文件输入失败"))
                    verifiedPaths.add(finalPath)
                    completedBytes += entry.size
                    activeFileUpload = null
                }

                mutableUi.update {
                    it.copy(
                        fileInputBusy = true,
                        fileInputProgress = 1f,
                    )
                }

                val pasteDeferred = CompletableDeferred<Result<Unit>>()
                writeRemoteFilesClipboard(
                    paths = verifiedPaths,
                    paste = pasteMode != "clipboard_only",
                    pasteMode = pasteMode,
                    onResult = { pasteDeferred.complete(it) },
                )
                val pasteRes = withTimeoutOrNull(15_000L) { pasteDeferred.await() }
                    ?: Result.failure(IllegalStateException(L10n.tr("文件输入失败")))
                pasteRes.getOrThrow()

                mutableUi.update {
                    it.copy(
                        fileInputBusy = false,
                        fileInputLabel = null,
                        fileInputProgress = null,
                    )
                }
                dispatchClipboardCallback { onResult(Result.success(verifiedPaths)) }
            } catch (cancelled: java.util.concurrent.CancellationException) {
                mutableUi.update {
                    it.copy(fileInputBusy = false, fileInputLabel = null, fileInputProgress = null)
                }
                throw cancelled
            } catch (err: Throwable) {
                activeFileUpload = null
                mutableUi.update {
                    it.copy(fileInputBusy = false, fileInputLabel = null, fileInputProgress = null)
                }
                dispatchClipboardCallback { onResult(Result.failure(err)) }
            } finally {
                if (activeFileUpload != null) {
                    activeFileUpload = null
                }
                cleanupStaged()
            }
        }
        fileInputBatchJob = job
    }

    private fun consumeDesktopUploadMessage(type: String, message: JsonObject): Boolean {
        val reqId = (message["requestId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        val uid = (message["uploadId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        val active = activeFileUpload
        val matchesActive = active != null &&
            ((reqId != null && reqId == active.requestId) || (uid != null && uid == active.uploadId))
        if (!matchesActive) {
            if (reqId?.startsWith("host-desktop:upload:") == true) {
                if (type == "file.upload.ready" && !uid.isNullOrBlank()) {
                    sendControl(buildJsonObject {
                        put("type", "file.upload.cancel")
                        put("protocolVersion", PROTOCOL_VERSION)
                        put("uploadId", uid)
                    })
                }
                return true
            }
            return false
        }
        val upload = active ?: return true
        when (type) {
            "file.upload.ready" -> {
                val received = (message["receivedBytes"] as? JsonPrimitive)?.longOrNull ?: -1L
                if (uid.isNullOrBlank() || received !in 0L..upload.size) {
                    upload.result.complete(Result.failure(IllegalStateException(L10n.tr("文件输入失败"))))
                    return true
                }
                upload.uploadId = uid
                upload.lastActivityMs = System.currentTimeMillis()
                val pct = ((upload.priorBatchBytes + received).toFloat() / upload.totalBatchBytes.toFloat()).coerceIn(0f, 0.99f)
                mutableUi.update { if (it.fileInputBusy) it.copy(fileInputProgress = pct) else it }
            }
            "file.upload.read" -> {
                val assigned = upload.uploadId
                val offset = (message["offset"] as? JsonPrimitive)?.longOrNull ?: return true
                val length = (message["length"] as? JsonPrimitive)?.intOrNull ?: return true
                if (assigned == null || uid != assigned || offset !in 0L..upload.size ||
                    length <= 0 || length.toLong() > upload.size - offset
                ) {
                    return true
                }
                val nowMs = System.currentTimeMillis()
                if (upload.lastSentOffset == offset &&
                    upload.lastSentLength == length &&
                    (nowMs - upload.lastSentAtMs) in 0L..1_499L
                ) {
                    // Suppress early duplicate read while the prior 1 MiB chunk is still draining in the 4 MiB transport queue.
                    return true
                }
                if (!upload.reading.compareAndSet(false, true)) {
                    return true
                }
                upload.lastActivityMs = nowMs
                scope.launch(ioDispatcher) {
                    try {
                        if (activeFileUpload !== upload || upload.result.isCompleted) return@launch
                        val buf = ByteArray(length)
                        RandomAccessFile(upload.file, "r").use { raf ->
                            raf.seek(offset)
                            raf.readFully(buf)
                        }
                        if (activeFileUpload === upload && !upload.result.isCompleted) {
                            if (!sendUploadChunk(assigned, offset, buf)) {
                                // ADR-0012: transient queue backpressure or path transition is non-fatal; Host will re-request this offset.
                                return@launch
                            }
                            upload.lastSentOffset = offset
                            upload.lastSentLength = length
                            upload.lastSentAtMs = System.currentTimeMillis()
                            val pct = ((upload.priorBatchBytes + offset + length).toFloat() / upload.totalBatchBytes.toFloat()).coerceIn(0f, 0.99f)
                            mutableUi.update { if (it.fileInputBusy) it.copy(fileInputProgress = pct) else it }
                        }
                    } catch (err: Throwable) {
                        upload.result.complete(Result.failure(err))
                    } finally {
                        upload.reading.set(false)
                    }
                }
            }
            "file.upload.progress" -> {
                val received = (message["receivedBytes"] as? JsonPrimitive)?.longOrNull ?: return true
                if (received in 0L..upload.size) {
                    upload.lastActivityMs = System.currentTimeMillis()
                    val pct = ((upload.priorBatchBytes + received).toFloat() / upload.totalBatchBytes.toFloat()).coerceIn(0f, 0.99f)
                    mutableUi.update { if (it.fileInputBusy) it.copy(fileInputProgress = pct) else it }
                }
            }
            "file.upload.finished" -> {
                val path = (message["path"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                val sha = (message["sha256"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                val sz = (message["size"] as? JsonPrimitive)?.longOrNull
                if (path.isNullOrBlank() || (sha != null && sha != upload.sha256) || (sz != null && sz != upload.size)) {
                    upload.result.complete(Result.failure(IllegalStateException(L10n.tr("文件输入失败"))))
                } else {
                    upload.result.complete(Result.success(path))
                }
            }
            "file.upload.failed", "protocol.error" -> {
                val errMsg = (message["message"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                    ?: L10n.tr("文件输入失败")
                upload.result.complete(Result.failure(IllegalStateException(errMsg)))
            }
        }
        return true
    }

    fun consumeBinaryFrame(frame: ArtifactChunkFrame): Boolean {
        if (!isRemoteDesktopTransferId(frame.transferId)) return false
        val currentSid = mutableUi.value.sessionId
        if (currentSid == null || frame.transferId != currentSid) {
            return true
        }
        if (isRemoteDesktopAudioPacket(frame.data)) {
            if (mutableUi.value.audioEnabled) {
                val audio = runCatching { decodeRemoteDesktopAudioPacket(frame.data) }.getOrNull()
                if (audio != null) {
                    audioPlayer.submitPacket(audio)
                }
            }
            return true
        }
        val media = runCatching { decodeRemoteDesktopMediaFrame(frame.data) }.getOrNull() ?: return true
        // Only clear udpMediaActive if the UDP P2P transport itself is no longer active (so a lossless E2EE
        // rescue IDR keyframe never flickers the P2P badge while 60fps P-frames continue over UDP!).
        if (mutableUi.value.udpMediaActive && udpClient?.isMediaActive() != true) {
            mutableUi.update {
                if (it.sessionId == currentSid && (it.udpMediaActive || it.udpPeerIsLan)) {
                    it.copy(udpMediaActive = false, udpPeerIsLan = false)
                } else {
                    it
                }
            }
        }
        decoder.submitFrame(currentSid, media)
        return true
    }

    private fun dispatchClipboardCallback(block: () -> Unit) {
        scope.launch(callbackDispatcher) { block() }
    }

    fun consumeControlMessage(message: JsonObject): Boolean {
        val type = (message["type"] as? JsonPrimitive)?.contentOrNull ?: return false
        if (type.startsWith("file.upload.") || (type == "protocol.error" &&
                ((message["requestId"] as? JsonPrimitive)?.contentOrNull?.startsWith("host-desktop:upload:") == true))
        ) {
            if (consumeDesktopUploadMessage(type, message)) return true
        }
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
                val reqId = parsed.requestId
                if (currentSid != null && parsed.activeSessionId == currentSid) {
                    pendingResumeConfigureReqId = null
                }
                val isResumeVerifyMiss =
                    reqId != null &&
                        reqId == pendingResumeConfigureReqId &&
                        parsed.activeSessionId != currentSid
                if (parsed.error == "unknown_desktop_session" && !isResumeVerifyMiss) {
                    return true
                }
                if (
                    isResumeVerifyMiss &&
                    currentSid != null &&
                    parsed.activeSessionId != currentSid &&
                    isReady()
                ) {
                    val isBg = synchronized(backgroundLifecycleLock) {
                        pendingForegroundResumeSid = null
                        pendingForegroundUdpCandidates = null
                        pendingResumeConfigureReqId = null
                        backgroundSuspended
                    }
                    if (isBg) {
                        stopSession(
                            sendStop = false,
                            preservePreferences = true,
                            clearDecoderSurface = true,
                            preserveBackgroundSuspension = true,
                        )
                    } else {
                        startOrResumeSession()
                    }
                    return true
                }
                val matchesActiveSession = currentSid != null && (parsed.activeSessionId == null || parsed.activeSessionId == currentSid)
                val isAuthoritativeSessionState = currentSid != null && parsed.activeSessionId == currentSid
                val nowWallMs = clockMs()
                val pendingModeReq = pendingStageModeReqId
                if (pendingModeReq != null && (parsed.requestId == pendingModeReq || nowWallMs >= pendingStageModeDeadlineMs)) {
                    pendingStageModeReqId = null
                }
                val pendingMic = pendingMicReqId
                if (pendingMic != null && (parsed.requestId == pendingMic || nowWallMs >= pendingMicDeadlineMs)) {
                    pendingMicReqId = null
                }
                val pendingPrivacyReq = pendingPrivacyCoverReqId
                if (pendingPrivacyReq != null && (
                        parsed.requestId == pendingPrivacyReq ||
                        (isAuthoritativeSessionState && (parsed.stage?.privacyCoverActive ?: false) == desiredStagePrivacyCover) ||
                        nowWallMs >= pendingPrivacyCoverDeadlineMs
                    )
                ) {
                    pendingPrivacyCoverReqId = null
                }
                var stopLocalMicFromHost = false
                val preStateUi = mutableUi.value
                val prevHostStageMode = preStateUi.hostState?.stage?.mode
                val prevEffectiveStageMode = prevHostStageMode ?: preStateUi.stageMode
                val prevActiveWindowId = preStateUi.hostState?.stage?.activeWindowId ?: preStateUi.stageTargetWindowId
                var controlRevokedByState = false
                var reconcileStageTransition = false
                var reconciledStageMode: RemoteDesktopStageMode? = null
                var reconciledNextWindowId: String? = null
                var matchedSwitchInState = false
                mutableUi.update { current ->
                    val nextControl = !userRequestedViewOnly && parsed.policy.allowInput
                    if (current.controlEnabled && !nextControl) {
                        controlRevokedByState = true
                    }
                    val verifiedActiveDisplayId = parsed.activeDisplayId?.takeIf { actId ->
                        parsed.displays.any { it.id == actId }
                    }
                    val nextDisplay = current.selectedDisplayId
                        ?.takeIf { sel -> parsed.displays.any { it.id == sel } }
                        ?: verifiedActiveDisplayId
                        ?: parsed.displays.firstOrNull { it.isPrimary }?.id
                        ?: parsed.displays.firstOrNull()?.id
                    val nextUdpMediaActive = if (
                        matchesActiveSession &&
                        parsed.transportMode == "e2ee"
                    ) {
                        false
                    } else {
                        current.udpMediaActive
                    }
                    val nextUdpPeerIsLan = if (!nextUdpMediaActive && parsed.transportMode != "udp_p2p") {
                        false
                    } else {
                        current.udpPeerIsLan
                    }
                    val nextAudio = if (matchesActiveSession && parsed.audioEnabled != null) {
                        parsed.audioEnabled
                    } else {
                        current.audioEnabled
                    }
                    audioPlayer.setEnabled(!backgroundSuspended && nextAudio)
                    val micLockedByPending = pendingMicReqId != null && nowWallMs < pendingMicDeadlineMs
                    val nextMicEnabled = when {
                        !nextControl || parsed.micSupported == false -> false
                        micLockedByPending -> current.micEnabled
                        isAuthoritativeSessionState && parsed.micEnabled == false && current.micEnabled -> false
                        else -> current.micEnabled
                    }
                    if (current.micEnabled && !nextMicEnabled) {
                        stopLocalMicFromHost = true
                    }
                    featureRetryCount = 0
                    val parsedStage = parsed.stage
                    val hostRecalledFromConfirmedStage =
                        isAuthoritativeSessionState &&
                        parsedStage?.mode == RemoteDesktopStageMode.Desktop &&
                        current.hostState?.stage?.mode == RemoteDesktopStageMode.Stage
                    if (pendingStageModeReqId != null &&
                        (parsed.requestId == pendingStageModeReqId ||
                            parsedStage?.mode == current.stageMode ||
                            hostRecalledFromConfirmedStage ||
                            nowWallMs >= pendingStageModeDeadlineMs)
                    ) {
                        pendingStageModeReqId = null
                        pendingStageModeDeadlineMs = 0L
                    }
                    val stageModeLockedByPending = pendingStageModeReqId != null && nowWallMs < pendingStageModeDeadlineMs
                    val nextStageMode = when {
                        parsed.platform != "darwin" && parsed.platform != "win32" -> RemoteDesktopStageMode.Desktop
                        stageModeLockedByPending -> current.stageMode
                        isAuthoritativeSessionState && parsedStage != null -> parsedStage.mode
                        else -> current.stageMode
                    }
                    val nextStageTargetWindowId = if (nextStageMode == RemoteDesktopStageMode.Desktop) {
                        null
                    } else if (!stageModeLockedByPending && isAuthoritativeSessionState && parsedStage != null) {
                        parsedStage.activeWindowId
                    } else if (isAuthoritativeSessionState && parsed.error == "window_not_found") {
                        parsedStage?.activeWindowId
                    } else {
                        parsedStage?.activeWindowId ?: current.stageTargetWindowId
                    }
                    if (!stageModeLockedByPending && isAuthoritativeSessionState && (parsedStage != null || nextStageMode == RemoteDesktopStageMode.Desktop)) {
                        reconcileStageTransition = true
                        reconciledStageMode = nextStageMode
                        reconciledNextWindowId = nextStageTargetWindowId
                    }
                    val activeSwitching = current.stageSwitchingTarget
                    if (
                        activeSwitching != null &&
                        parsedStage != null &&
                        parsedStage.mode == RemoteDesktopStageMode.Stage &&
                        shouldConfirmStageSwitch(
                            activeSwitching,
                            parsedStage.activeWindowId,
                            parsedStage.activeBundleId,
                        )
                    ) {
                        matchedSwitchInState = true
                    }
                    val privacyCoverLockedByPending =
                        pendingPrivacyCoverReqId != null && nowWallMs < pendingPrivacyCoverDeadlineMs
                    val nextStagePrivacyCover = when {
                        privacyCoverLockedByPending -> current.stagePrivacyCover
                        !stageModeLockedByPending &&
                            isAuthoritativeSessionState &&
                            parsedStage?.privacyCoverActive != null -> {
                            desiredStagePrivacyCover = parsedStage.privacyCoverActive
                            parsedStage.privacyCoverActive
                        }
                        !stageModeLockedByPending &&
                            isAuthoritativeSessionState &&
                            nextStageMode == RemoteDesktopStageMode.Desktop -> {
                            desiredStagePrivacyCover = false
                            false
                        }
                        else -> current.stagePrivacyCover
                    }
                    val nextHostState = if (
                        isAuthoritativeSessionState &&
                        parsedStage == null &&
                        current.hostState?.stage != null
                    ) {
                        parsed.copy(stage = current.hostState.stage)
                    } else {
                        parsed
                    }
                    current.copy(
                        hostState = nextHostState,
                        selectedDisplayId = nextDisplay,
                        controlEnabled = nextControl,
                        userRequestedViewOnly = userRequestedViewOnly,
                        audioEnabled = nextAudio,
                        micEnabled = nextMicEnabled,
                        micLevel = if (nextMicEnabled) current.micLevel else 0f,
                        dragLocked = if (nextControl) current.dragLocked else false,
                        mouseSwitchState = if (nextControl) current.mouseSwitchState else StageMouseSwitchState(),
                        stickyModifiers = if (nextControl) current.stickyModifiers else emptySet(),
                        lockedModifiers = if (nextControl) current.lockedModifiers else emptySet(),
                        activeCodec = parsed.activeCodec ?: current.activeCodec,
                        udpMediaActive = nextUdpMediaActive,
                        udpPeerIsLan = nextUdpPeerIsLan,
                        rttMs = fallbackRttMs ?: current.rttMs,
                        connecting = if (!parsed.policy.enabled || parsed.permissions.screenRecording == "denied" || (current.sessionId == null && parsed.error != null)) false else current.connecting,
                        error = parsed.error,
                        stageNotice = if (isAuthoritativeSessionState && !parsed.error.isNullOrBlank()) {
                            L10n.tr(parsed.error)
                        } else {
                            current.stageNotice
                        },
                        stageMode = nextStageMode,
                        stageTargetWindowId = nextStageTargetWindowId,
                        stagePrivacyCover = nextStagePrivacyCover,
                        stageLauncherRequestedOpen = if (
                            isAuthoritativeSessionState &&
                            !stageModeLockedByPending &&
                            nextStageMode == RemoteDesktopStageMode.Stage &&
                            current.hostState?.stage?.mode != RemoteDesktopStageMode.Stage &&
                            parsedStage != null &&
                            parsedStage.activeWindowId == null &&
                            current.stageSwitchingTarget == null
                        ) {
                            true
                        } else {
                            current.stageLauncherRequestedOpen
                        },
                        stageMenu = if (parsedStage != null && parsedStage.activePid != current.stageMenu.cachedPid) {
                            StageMenuStateUi(cachedPid = parsedStage.activePid)
                        } else {
                            current.stageMenu
                        },
                    ).withRefreshedActiveStageIcon()
                }
                if (!controlRevokedByState && reconcileStageTransition) {
                    reconcileMouseHoldForStageTargetTransition(
                        previousMode = prevEffectiveStageMode,
                        previousWindowId = prevActiveWindowId,
                        nextWindowId = reconciledNextWindowId,
                        nextMode = reconciledStageMode,
                    )
                }
                if (stopLocalMicFromHost) {
                    micBackend.stop()
                }
                if (mutableUi.value.mouseSwitchState.heldButtons.isEmpty()) {
                    heldMouseKeepaliveJob?.cancel()
                    heldMouseKeepaliveJob = null
                }
                if (matchedSwitchInState) {
                    markStageSwitchConfirmed()
                }
                if (parsed.stage?.mode == RemoteDesktopStageMode.Stage) {
                    val curUi = mutableUi.value
                    val justEnteredStage = prevHostStageMode != RemoteDesktopStageMode.Stage
                    if (justEnteredStage && curUi.videoWidth > 0 && !stageFrameMatchesExpectedGeometry(curUi.videoWidth, curUi.videoHeight, parsed.stage.shownArea)) {
                        if (!curUi.stageLayoutSettling) {
                            beginStageLayoutSettling(null, timeoutMs = 850L)
                        }
                    } else {
                        tryScheduleStageRevealOnMatchingFrame()
                    }
                    if (
                        isAuthoritativeSessionState &&
                        stageLauncherOpen &&
                        curUi.stageLauncher.apps.isEmpty() &&
                        !curUi.stageLauncher.loading
                    ) {
                        requestStageLauncher(includeThumbnails = true, force = true)
                    }
                } else if (parsed.stage?.mode == RemoteDesktopStageMode.Desktop && pendingStageModeReqId == null) {
                    clearStageLayoutSettling()
                }
                if (!parsed.policy.allowInput || parsed.controlEnabled == true) {
                    healedControlSessionId = null
                }
                val postUi = mutableUi.value
                val sid = postUi.sessionId
                if (
                    sid != null &&
                    parsed.activeSessionId == sid &&
                    parsed.policy.allowInput &&
                    postUi.controlEnabled &&
                    parsed.controlEnabled == false &&
                    startDispatchedSessionId == sid &&
                    healedControlSessionId != sid &&
                    isReady()
                ) {
                    healedControlSessionId = sid
                    val healReqId = connectionRequestId()
                    trackedRequestIds.add(healReqId)
                    sendControl(
                        buildHostDesktopConfigurePayload(
                            sessionId = sid,
                            requestId = healReqId,
                            controlEnabled = true,
                        ),
                    )
                }
                if (offer != null && sid != null && (parsed.activeSessionId == null || parsed.activeSessionId == sid)) {
                    udpClient?.applyOffer(offer)
                }
                return true
            }
            "host.desktop.ended" -> {
                val ended = parseHostDesktopEndedMessage(message) ?: return true
                val currentSid = mutableUi.value.sessionId
                if (ended.sessionId == locallyStoppedSessionId || (currentSid == null && ended.reason == "stopped")) {
                    return true
                }
                if (currentSid == null || ended.sessionId == currentSid) {
                    needsFreshSurfaceOnNextStart = true
                    clearStageSwitchingJobsAndState()
                    clearStageLayoutSettling()
                    audioPlayer.stop()
                    micBackend.stop()
                    pendingMicReqId = null
                    pendingMicDeadlineMs = 0L
                    closeUdpInternal()
                    heldMouseKeepaliveJob?.cancel()
                    heldMouseKeepaliveJob = null
                    resetPendingMoveInternal(resetActivity = true)
                    decoder.resetForSession(null, clearSurface = true)
                    mutableJpegFrame.value = null
                    mutableCursor.value = null
                    mutableUi.update { current ->
                        current.copy(
                            sessionId = null,
                            streaming = false,
                            connecting = false,
                            selectedDisplayId = if (current.isStageModeActive) null else current.selectedDisplayId,
                            videoWidth = 0,
                            videoHeight = 0,
                            stageSwitchingTarget = null,
                            stageSwitchingOverlayVisible = false,
                            controlEnabled = resolveDesiredControl(current.hostState?.policy),
                            userRequestedViewOnly = userRequestedViewOnly,
                            micEnabled = false,
                            micLevel = 0f,
                            dragLocked = false,
                            mouseSwitchState = StageMouseSwitchState(),
                            stickyModifiers = emptySet(),
                            lockedModifiers = emptySet(),
                            udpMediaActive = false,
                            udpPeerIsLan = false,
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
                        cursorMatchesActiveDisplay(
                            cursorMsg.cursor,
                            mutableUi.value.activeDisplay?.id,
                            mutableUi.value.hostState?.activeDisplayId,
                            mutableUi.value.isStageModeActive,
                        ) &&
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
                if (res.autoSync && res.ok) {
                    val syncedText = res.text.orEmpty()
                    if (syncedText.isNotEmpty() && mutableUi.value.clipboardSyncEnabled) {
                        mutableUi.update {
                            it.copy(
                                lastAutoSyncedClipboardText = syncedText,
                                lastAutoSyncedClipboardSeq = it.lastAutoSyncedClipboardSeq + 1L,
                                stageNotice = L10n.tr("已复制到手机剪贴板"),
                            )
                        }
                    }
                    return true
                }
                if (readCb != null) {
                    val result = if (res.ok) {
                        Result.success(res.text.orEmpty())
                    } else {
                        Result.failure(IllegalStateException(res.error ?: L10n.tr("读取电脑剪贴板失败")))
                    }
                    dispatchClipboardCallback { readCb(result) }
                }
                if (writeCb != null) {
                    if (res.ok) {
                        lastFileInputPasted = (res.pasted != false)
                    }
                    val result = if (res.ok) {
                        Result.success(Unit)
                    } else {
                        Result.failure(IllegalStateException(res.error ?: L10n.tr("写入电脑剪贴板失败")))
                    }
                    dispatchClipboardCallback { writeCb(result) }
                }
                return true
            }
            "host.desktop.notification" -> {
                if (!notificationsFeatureNegotiated) return true
                val parsed = parseHostDesktopNotificationMessage(message) ?: return true
                onDesktopNotification?.invoke(parsed)
                return true
            }
            "host.desktop.stage.launcher.state",
            "host.desktop.stage.window.action.result",
            "host.desktop.stage.text.commit.result",
            "host.desktop.stage.menu.state",
            "host.desktop.stage.menu.invoke.result",
            "host.desktop.stage.event",
            "host.desktop.stage.plugin.surface",
            "host.desktop.stage.plugin.state",
            -> return consumeStageMessage(type, message)
            "protocol.error" -> {
                val reqId = (message["requestId"] as? JsonPrimitive)?.contentOrNull ?: return false
                if (!trackedRequestIds.remove(reqId)) return false
                val errCode = (message["code"] as? JsonPrimitive)?.contentOrNull
                val errMsg = (message["message"] as? JsonPrimitive)?.contentOrNull
                    ?: errCode
                    ?: L10n.tr("远程桌面请求失败")
                val isStartReq = reqId == startRequestId
                val isFeatureUnnegotiated = errCode == "agent_feature_required" || errMsg.contains("未协商")
                val readCb = pendingClipboardReads.remove(reqId)
                val writeCb = pendingClipboardWrites.remove(reqId)
                if (readCb != null) {
                    dispatchClipboardCallback { readCb(Result.failure(IllegalStateException(errMsg))) }
                }
                if (writeCb != null) {
                    dispatchClipboardCallback { writeCb(Result.failure(IllegalStateException(errMsg))) }
                }
                if (isFeatureUnnegotiated && featureRetryCount < 3) {
                    featureRetryCount += 1
                    onRequestFeatureRenegotiation()
                    if (isStartReq || (screenOpen && !mutableUi.value.streaming)) {
                        startRequestId = null
                        startDispatchedSessionId = null
                        closeUdpInternal()
                        telemetryJob?.cancel()
                        telemetryJob = null
                        mutableUi.update {
                            it.copy(
                                sessionId = null,
                                streaming = false,
                                connecting = screenOpen,
                                clipboardBusy = false,
                                error = null,
                            )
                        }
                        featureRetryJob?.cancel()
                        featureRetryJob = scope.launch {
                            delay(120L)
                            val deadline = clockMs() + 3_000L
                            while (isActive && screenOpen && mutableUi.value.sessionId == null && clockMs() < deadline) {
                                if (isReady()) {
                                    startOrResumeSession()
                                    break
                                }
                                delay(80L)
                            }
                        }
                    } else {
                        mutableUi.update { it.copy(clipboardBusy = false) }
                    }
                    return true
                }
                if (isStartReq) {
                    startRequestId = null
                    startDispatchedSessionId = null
                    closeUdpInternal()
                    telemetryJob?.cancel()
                    telemetryJob = null
                }
                stageSwitchingOverlayDelayJob?.cancel()
                stageSwitchingOverlayDelayJob = null
                mutableUi.update {
                    it.copy(
                        sessionId = if (isStartReq) null else it.sessionId,
                        connecting = false,
                        clipboardBusy = false,
                        stageSwitchingTarget = null,
                        stageSwitchingOverlayVisible = false,
                        stageLauncher = it.stageLauncher.copy(loading = false),
                        error = errMsg,
                    )
                }
                return true
            }
            else -> return false
        }
    }

    fun consumeStageMessage(type: String, message: JsonObject): Boolean {
        when (type) {
            "host.desktop.stage.launcher.state" -> {
                val parsed = parseHostDesktopStageLauncherState(message) ?: return true
                trackedRequestIds.remove(parsed.requestId)
                if (parsed.sessionId != mutableUi.value.sessionId) return true
                val (mergedApps, mergedWindows) = stageHostIconStore.ingestAndHydrate(
                    apps = parsed.apps,
                    windows = parsed.windows,
                )
                mutableUi.update { current ->
                    current.copy(
                        stageLauncher = StageLauncherStateUi(
                            windows = mergedWindows,
                            apps = mergedApps,
                            loading = false,
                            error = parsed.error,
                            updatedAtMs = clockMs(),
                        ),
                    ).withRefreshedActiveStageIcon()
                }
                return true
            }
            "host.desktop.stage.window.action.result" -> {
                val res = parseHostDesktopStageWindowActionResult(message) ?: return true
                trackedRequestIds.remove(res.requestId)
                val quitAppName = pendingStageQuitNames.remove(res.requestId)
                if (res.sessionId != mutableUi.value.sessionId) return true
                val isLatestAction = latestStageWindowActionReqId == res.requestId
                if (isLatestAction) {
                    latestStageWindowActionReqId = null
                }
                if (!res.ok) {
                    if (res.error == "stage_action_cancelled" || res.error == "superseded") {
                        if (isLatestAction) {
                            clearStageSwitchingJobsAndState()
                        }
                        return true
                    }
                    val failureNotice = if (res.error == "protected_system_app") {
                        L10n.tr("系统核心应用不可结束")
                    } else {
                        res.error ?: L10n.tr("窗口已关闭")
                    }
                    if (isLatestAction) {
                        clearStageSwitchingJobsAndState()
                        mutableUi.update { current ->
                            current.copy(stageNotice = failureNotice)
                        }
                    } else {
                        mutableUi.update { current ->
                            current.copy(stageNotice = failureNotice)
                        }
                    }
                    if ((res.action == StageWindowActionKind.Focus ||
                        res.action == StageWindowActionKind.Close ||
                        res.action == StageWindowActionKind.QuitApp) && stageLauncherOpen
                    ) {
                        requestStageLauncher(includeThumbnails = true, force = true)
                    }
                } else {
                    when (res.action) {
                        StageWindowActionKind.Close -> {
                            if (stageLauncherOpen) {
                                requestStageLauncher(includeThumbnails = true, force = true)
                            }
                        }
                        StageWindowActionKind.QuitApp -> {
                            val notice = if (!quitAppName.isNullOrBlank()) {
                                L10n.tr("已结束 {0}", quitAppName)
                            } else {
                                L10n.tr("已结束应用与后台进程")
                            }
                            mutableUi.update { it.copy(stageNotice = notice) }
                            if (stageLauncherOpen) {
                                requestStageLauncher(includeThumbnails = true, force = true)
                            }
                        }
                        StageWindowActionKind.SnapSecondary -> {
                            mutableUi.update { it.copy(stageNotice = L10n.tr("已贴靠下半屏")) }
                            if (stageLauncherOpen) {
                                requestStageLauncher(includeThumbnails = true, force = true)
                            }
                        }
                        StageWindowActionKind.UnsnapSecondary -> {
                            mutableUi.update { current ->
                                val prevHost = current.hostState
                                val prevStage = prevHost?.stage
                                current.copy(
                                    hostState = if (prevHost != null && prevStage != null) {
                                        prevHost.copy(
                                            stage = prevStage.copy(
                                                secondaryWindowId = null,
                                                secondaryPid = null,
                                                secondaryAppName = null,
                                                splitRatio = null,
                                            ),
                                        )
                                    } else {
                                        prevHost
                                    },
                                    stageNotice = L10n.tr("已退出上下分屏"),
                                )
                            }
                            if (stageLauncherOpen) {
                                requestStageLauncher(includeThumbnails = true, force = true)
                            }
                        }
                        StageWindowActionKind.Focus,
                        StageWindowActionKind.OpenApp,
                        -> {
                            if (isLatestAction || mutableUi.value.stageSwitchingTarget != null) {
                                mutableUi.update { current ->
                                    current.copy(
                                        stageTargetWindowId = res.windowId ?: current.stageTargetWindowId,
                                    )
                                }
                                markStageSwitchConfirmed()
                            }
                        }
                        StageWindowActionKind.NewWindow -> {
                            if (!res.windowId.isNullOrEmpty() && (isLatestAction || mutableUi.value.stageSwitchingTarget != null)) {
                                mutableUi.update { current ->
                                    current.copy(
                                        stageTargetWindowId = res.windowId,
                                    )
                                }
                                markStageSwitchConfirmed()
                            }
                        }
                    }
                }
                return true
            }
            "host.desktop.stage.text.commit.result" -> {
                val res = parseHostDesktopStageTextCommitResult(message) ?: return true
                trackedRequestIds.remove(res.requestId)
                if (res.sessionId != mutableUi.value.sessionId) return true
                if (!res.ok && !res.error.isNullOrBlank()) {
                    mutableUi.update { it.copy(stageNotice = res.error) }
                }
                return true
            }
            "host.desktop.stage.menu.state" -> {
                val parsed = parseHostDesktopStageMenuState(message) ?: return true
                trackedRequestIds.remove(parsed.requestId)
                if (parsed.sessionId != mutableUi.value.sessionId) return true
                val isSearchReply = latestStageMenuSearchReqId == parsed.requestId
                if (isSearchReply) {
                    latestStageMenuSearchReqId = null
                }
                var autoFetchFirstRootPath: List<Int>? = null
                mutableUi.update { current ->
                    val prevMenu = current.stageMenu
                    val nextMenu = when {
                        isSearchReply -> prevMenu.copy(
                            searchItems = parsed.items,
                            loading = false,
                            cachedPid = parsed.pid ?: prevMenu.cachedPid,
                        )
                        !parsed.parentPath.isNullOrEmpty() -> {
                            val key = parsed.parentPath.joinToString(".")
                            prevMenu.copy(
                                childrenByPathKey = prevMenu.childrenByPathKey + (key to parsed.items),
                                loading = false,
                                cachedPid = parsed.pid ?: prevMenu.cachedPid,
                            )
                        }
                        else -> {
                            val firstSub = parsed.items.firstOrNull { it.hasSubmenu }
                            if (firstSub != null && !prevMenu.childrenByPathKey.containsKey(firstSub.pathKey)) {
                                autoFetchFirstRootPath = firstSub.menuPath
                            }
                            prevMenu.copy(
                                topItems = parsed.items,
                                loading = false,
                                cachedPid = parsed.pid ?: prevMenu.cachedPid,
                            )
                        }
                    }
                    current.copy(
                        stageMenu = nextMenu,
                        stageNotice = parsed.error ?: current.stageNotice,
                    )
                }
                autoFetchFirstRootPath?.let { requestStageMenu(parentPath = it) }
                return true
            }
            "host.desktop.stage.menu.invoke.result" -> {
                val res = parseHostDesktopStageMenuInvokeResult(message) ?: return true
                trackedRequestIds.remove(res.requestId)
                if (res.sessionId != mutableUi.value.sessionId) return true
                val notice = if (res.ok) {
                    res.triggeredTitle?.takeIf { it.isNotBlank() }?.let { L10n.tr("已执行：{0}", it) }
                } else {
                    res.error ?: L10n.tr("菜单执行失败")
                }
                if (!notice.isNullOrBlank()) {
                    mutableUi.update { it.copy(stageNotice = notice) }
                }
                return true
            }
            "host.desktop.stage.event" -> {
                val ev = parseHostDesktopStageEvent(message) ?: return true
                if (ev.sessionId != mutableUi.value.sessionId) return true
                when (ev.eventKind) {
                    StageEventKind.WindowClosed -> {
                        var shouldOpenLauncher = false
                        var clearSwitching = false
                        var releaseMouseForClosedActive = false
                        mutableUi.update { current ->
                            val isActiveClosed = ev.windowId != null &&
                                (ev.windowId == current.stageTargetWindowId || ev.windowId == current.hostState?.stage?.activeWindowId)
                            val isSwitchingClosed = ev.windowId != null && ev.windowId == current.stageSwitchingTarget?.windowId
                            val isSecondaryClosed = ev.windowId != null &&
                                ev.windowId == current.hostState?.stage?.secondaryWindowId
                            if (isActiveClosed) {
                                shouldOpenLauncher = true
                                releaseMouseForClosedActive = true
                            }
                            if (isActiveClosed || isSwitchingClosed) {
                                clearSwitching = true
                            }
                            val remainingWindows = if (ev.windowId != null) {
                                current.stageLauncher.windows.filterNot { it.windowId == ev.windowId }
                            } else {
                                current.stageLauncher.windows
                            }
                            val prevHost = current.hostState
                            val prevStage = prevHost?.stage
                            val nextHost = when {
                                isActiveClosed && prevHost != null && prevStage != null -> prevHost.copy(
                                    stage = prevStage.copy(
                                        activeWindowId = null,
                                        activePid = null,
                                        activeAppName = null,
                                        activeBundleId = null,
                                        activeDocumentPath = null,
                                    ),
                                )
                                isSecondaryClosed && prevHost != null && prevStage != null -> prevHost.copy(
                                    stage = prevStage.copy(
                                        secondaryWindowId = null,
                                        secondaryPid = null,
                                        secondaryAppName = null,
                                        splitRatio = null,
                                    ),
                                )
                                else -> prevHost
                            }
                            current.copy(
                                hostState = nextHost,
                                stageTargetWindowId = if (isActiveClosed) null else current.stageTargetWindowId,
                                stageSwitchingTarget = if (isActiveClosed) null else current.stageSwitchingTarget,
                                stageSwitchingOverlayVisible = if (isActiveClosed) false else current.stageSwitchingOverlayVisible,
                                stageNotice = when {
                                    isActiveClosed -> L10n.tr("窗口已关闭")
                                    isSecondaryClosed -> L10n.tr("已退出上下分屏")
                                    else -> current.stageNotice
                                },
                                stageLauncherRequestedOpen = if (isActiveClosed) true else current.stageLauncherRequestedOpen,
                                stageLauncher = current.stageLauncher.copy(windows = remainingWindows),
                            ).withRefreshedActiveStageIcon()
                        }
                        if (releaseMouseForClosedActive) {
                            releaseMouseButtonsForTargetSwitch()
                        }
                        if (clearSwitching) {
                            clearStageSwitchingJobsAndState()
                        }
                        if (stageLauncherOpen) {
                            requestStageLauncher(includeThumbnails = true, force = true)
                        }
                    }
                    StageEventKind.FocusChanged -> {
                        val preFocusUi = mutableUi.value
                        val prevFocusWinId = preFocusUi.hostState?.stage?.activeWindowId ?: preFocusUi.stageTargetWindowId
                        val nextFocusWinId = ev.windowId ?: prevFocusWinId
                        var matchedSwitch = false
                        mutableUi.update { current ->
                            val prevHost = current.hostState
                            val prevStage = prevHost?.stage
                            val nextDocPath = when {
                                ev.hasActiveDocumentPath -> ev.activeDocumentPath
                                ev.windowId != null && ev.windowId != prevStage?.activeWindowId -> null
                                else -> prevStage?.activeDocumentPath
                            }
                            val nextStage = if (prevStage != null) {
                                prevStage.copy(
                                    activeWindowId = ev.windowId ?: prevStage.activeWindowId,
                                    activePid = ev.pid ?: prevStage.activePid,
                                    activeAppName = ev.appName ?: prevStage.activeAppName,
                                    activeBundleId = ev.bundleId ?: prevStage.activeBundleId,
                                    activeDocumentPath = nextDocPath,
                                    shownArea = ev.shownArea ?: prevStage.shownArea,
                                )
                            } else {
                                RemoteDesktopStageStateUi(
                                    mode = current.stageMode,
                                    backend = if (prevHost?.platform == "win32") {
                                        RemoteDesktopStageBackend.WinIddVirtualDisplay
                                    } else {
                                        RemoteDesktopStageBackend.CgVirtualDisplay
                                    },
                                    activeWindowId = ev.windowId,
                                    activePid = ev.pid,
                                    activeAppName = ev.appName,
                                    activeBundleId = ev.bundleId,
                                    activeDocumentPath = nextDocPath,
                                    shownArea = ev.shownArea,
                                )
                            }
                            val switching = current.stageSwitchingTarget
                            if (switching != null && shouldConfirmStageSwitch(switching, ev.windowId, ev.bundleId)) {
                                matchedSwitch = true
                            }
                            current.copy(
                                hostState = prevHost?.copy(stage = nextStage),
                                stageTargetWindowId = ev.windowId ?: current.stageTargetWindowId,
                                stageLauncherRequestedOpen = false,
                                stageMenu = if (ev.pid != null && ev.pid != current.stageMenu.cachedPid) {
                                    StageMenuStateUi(cachedPid = ev.pid)
                                } else {
                                    current.stageMenu
                                },
                            ).withRefreshedActiveStageIcon()
                        }
                        reconcileMouseHoldForStageTargetTransition(
                            previousMode = RemoteDesktopStageMode.Stage,
                            previousWindowId = prevFocusWinId,
                            nextWindowId = nextFocusWinId,
                            nextMode = RemoteDesktopStageMode.Stage,
                        )
                        if (matchedSwitch) {
                            markStageSwitchConfirmed()
                        } else {
                            tryScheduleStageRevealOnMatchingFrame()
                        }
                    }
                    StageEventKind.LayoutUpdated -> {
                        val area = ev.shownArea
                        if (area == null && !ev.hasActiveDocumentPath) return true
                        mutableUi.update { current ->
                            val prevHost = current.hostState ?: return@update current
                            val prevStage = prevHost.stage ?: return@update current
                            current.copy(
                                hostState = prevHost.copy(
                                    stage = prevStage.copy(
                                        shownArea = area ?: prevStage.shownArea,
                                        activeDocumentPath = if (ev.hasActiveDocumentPath) {
                                            ev.activeDocumentPath
                                        } else {
                                            prevStage.activeDocumentPath
                                        },
                                    ),
                                ),
                            )
                        }
                        if (area != null) {
                            tryScheduleStageRevealOnMatchingFrame()
                        }
                    }
                    StageEventKind.TextFocus -> {
                        val tapTriggered = ev.tapTriggered == true
                        val nextSeq = if (tapTriggered) stageTapFocusSeq.incrementAndGet() else 0
                        mutableUi.update { current ->
                            val nextFocused = ev.focused ?: false
                            val nextSecure = if (nextFocused) {
                                ev.secure ?: current.stageTextFocus.secure
                            } else {
                                false
                            }
                            current.copy(
                                stageTextFocus = StageTextFocusUi(
                                    focused = nextFocused,
                                    caretNormRect = ev.caretNormRect,
                                    secure = nextSecure,
                                ),
                                stageTapFocusSettlement = if (tapTriggered) {
                                    StageTapFocusSettlementUi(
                                        seq = nextSeq,
                                        focused = nextFocused,
                                        tapHitEditable = ev.tapHitEditable == true,
                                        secure = nextSecure,
                                    )
                                } else {
                                    current.stageTapFocusSettlement
                                },
                            )
                        }
                    }
                    StageEventKind.PrivacyCoverChanged -> {
                        pendingPrivacyCoverReqId = null
                        pendingPrivacyCoverDeadlineMs = 0L
                        val active = ev.privacyCoverActive ?: false
                        desiredStagePrivacyCover = active
                        mutableUi.update { current ->
                            val wasActive = current.stagePrivacyCover
                            val prevHost = current.hostState
                            val prevStage = prevHost?.stage
                            current.copy(
                                stagePrivacyCover = active,
                                hostState = if (prevHost != null && prevStage != null) {
                                    prevHost.copy(stage = prevStage.copy(privacyCoverActive = active))
                                } else {
                                    prevHost
                                },
                                stageNotice = if (wasActive && !active) {
                                    L10n.tr("隐私黑屏已在电脑端解除")
                                } else {
                                    current.stageNotice
                                },
                            )
                        }
                    }
                }
                return true
            }
            "host.desktop.stage.plugin.surface" -> {
                if (!mutableUi.value.stagePluginsNegotiated) return true
                val env = parseHostDesktopStagePluginSurfaceMessage(message) ?: return true
                val activeSid = mutableUi.value.sessionId
                if (activeSid != null && env.sessionId != activeSid) return true
                val nowMs = pluginMonotonicMs()
                var shouldClearQueues = false
                mutableUi.update { current ->
                    if (env.revision < current.stagePluginRevision && current.stagePluginSurface != null && env.surface != null) {
                        return@update current
                    }
                    if (env.surface == null) {
                        shouldClearQueues = true
                        return@update current.copy(
                            stagePluginRevision = env.revision,
                            stagePluginSurface = null,
                            stagePluginState = emptyMap(),
                        )
                    }
                    if (current.stagePluginSurface?.pluginId != env.surface.pluginId) {
                        shouldClearQueues = true
                    }
                    val merged = LinkedHashMap(env.state)
                    if (!shouldClearQueues) {
                        synchronized(pluginContinuousLock) {
                            for ((ctrlId, untilMs) in pluginSliderProtectedUntilMs) {
                                if (nowMs < untilMs) {
                                    current.stagePluginState[ctrlId]?.let { merged[ctrlId] = it }
                                }
                            }
                        }
                    }
                    current.copy(
                        stagePluginRevision = env.revision,
                        stagePluginSurface = env.surface,
                        stagePluginState = merged,
                    )
                }
                if (shouldClearQueues) {
                    clearStagePluginContinuousQueues()
                }
                return true
            }
            "host.desktop.stage.plugin.state" -> {
                if (!mutableUi.value.stagePluginsNegotiated) return true
                val patchEnv = parseHostDesktopStagePluginStateMessage(message) ?: return true
                val activeSid = mutableUi.value.sessionId
                if (activeSid != null && patchEnv.sessionId != activeSid) return true
                val nowMs = pluginMonotonicMs()
                mutableUi.update { current ->
                    val activeSurface = current.stagePluginSurface ?: return@update current
                    if (activeSurface.pluginId != patchEnv.pluginId) return@update current
                    val nextMap = LinkedHashMap(current.stagePluginState)
                    synchronized(pluginContinuousLock) {
                        for ((k, v) in patchEnv.patch) {
                            val untilMs = pluginSliderProtectedUntilMs[k]
                            if (untilMs != null && nowMs < untilMs) continue
                            nextMap[k] = v
                        }
                    }
                    val noticeMsg = patchEnv.displayNotice
                    current.copy(
                        stagePluginRevision = maxOf(current.stagePluginRevision, patchEnv.revision),
                        stagePluginState = nextMap,
                        stageNotice = if (!noticeMsg.isNullOrBlank()) noticeMsg else current.stageNotice,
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
        controlTxClosed.set(true)
        clearControlTxQueue()
        ioScope.cancel()
        controlTxExecutor.shutdown()
        audioPlayer.close()
        micBackend.close()
        decoder.close()
    }
}
